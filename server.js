// Ghostprint server: serves the game page and relays online rooms.
// Players connect over WebSocket, or, where that is blocked, over plain HTTPS (an event stream down and small
// batched posts up, with long polling as a last resort). Both routes share the same rooms.
// Nothing is written to disk and no personal data is kept: rooms live in memory and vanish when empty.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const BUILD = '2026-12-22.4';
const PORT = +process.env.PORT || 10000;
const PUBLIC = path.join(__dirname, 'public');
const LIMITS = {
  maxConnections: +process.env.MAX_CONNECTIONS || 300, // players on the whole server
  maxPerIp: +process.env.MAX_PER_IP || 40,              // players from one address (a shared phone network counts as one)
  maxGameRooms: +process.env.MAX_ROOMS || 120,
  maxPerRoom: 6,                                        // players in a game room
  maxMessage: 16 * 1024,                                // bytes per WebSocket message (a whole state is at most maxPresence)
  maxBatch: 16 * 1024, maxBatchMsgs: 40,                // bytes and messages per post on the backup route
  maxPresence: 4096,                                    // bytes of one player's state
  ratePerSec: 60, burst: 120,                           // messages per player
  opensPerMin: 30,                                      // new backup-route sessions per address per minute
  graceMs: 15000,                                       // a dropped player keeps their seat this long
  idleMs: 30000,                                        // a backup-route session with nothing attached closes after this
  pollHoldMs: 20000, maxQueue: 600,
  wsBacklog: 24 * 1024,                                 // bytes waiting on a WebSocket before state starts merging
  heartbeatMs: 2000,
};
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.woff2': 'font/woff2', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8' };
// For tests only, leave unset when hosting: TEST_DELAY_MS delays every message the server sends;
// TEST_WAKE_MS holds every request for that long after start, like a sleeping server waking up.
const DELAY = +process.env.TEST_DELAY_MS || 0;
const WAKE_UNTIL = Date.now() + (+process.env.TEST_WAKE_MS || 0);
const started = Date.now();
const token = n => crypto.randomBytes(n).toString('hex');
const ipOf = req => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
const sameOrigin = req => { const o = req.headers.origin; if (!o) return true; try { return new URL(o).host === req.headers.host; } catch { return false; } };

// ---------- players ----------
// A player keeps one id while their connection drops and comes back; the route underneath can change.
const players = new Map();  // id -> player
const byResume = new Map(); // resume token -> player
const perIp = new Map();
let nextId = 1;
function admit(ip) { return players.size < LIMITS.maxConnections && (perIp.get(ip) || 0) < LIMITS.maxPerIp; }
function newPlayer(ip) {
  const p = { id: 'p' + (nextId++).toString(36) + token(2), rt: token(16), ip, rooms: new Set(), tokens: LIMITS.burst, last: Date.now(), tr: null, timer: null, gone: false };
  p.send = (s, key, obj) => {
    if (!p.tr) return;
    if (!DELAY) return p.tr.send(s, key, obj);
    const tr = p.tr; setTimeout(() => { if (p.tr === tr) tr.send(s, key, obj); }, DELAY);
  };
  players.set(p.id, p); byResume.set(p.rt, p); perIp.set(ip, (perIp.get(ip) || 0) + 1);
  return p;
}
function attach(p, tr) {
  if (p.tr && p.tr !== tr) p.tr.kick();
  clearTimeout(p.timer); p.timer = null; p.tr = tr;
  p.send(JSON.stringify({ t: 'hello', id: p.id, rt: p.rt }));
}
function detach(p, tr, now) {
  if (p.tr !== tr || p.gone) return;
  p.tr = null;
  if (now) return finish(p);
  p.timer = setTimeout(() => finish(p), LIMITS.graceMs);
}
function finish(p) {
  if (p.gone) return; p.gone = true; clearTimeout(p.timer);
  if (p.tr) { const t = p.tr; p.tr = null; t.kick(); }
  for (const name of [...p.rooms]) leave(p, name);
  players.delete(p.id); byResume.delete(p.rt);
  const n = (perIp.get(p.ip) || 1) - 1; if (n <= 0) perIp.delete(p.ip); else perIp.set(p.ip, n);
}
function claim(req, url) {
  // a returning player names their resume token and keeps their id and seats; anyone else is a new player
  const ip = ipOf(req);
  const old = byResume.get(url.searchParams.get('resume') || '');
  if (old && !old.gone) return old;
  return admit(ip) ? newPlayer(ip) : null;
}

// ---------- rooms ----------
// A room holds players by id; each has a small "presence" object the game writes (name, pick, inputs, or the host's snapshot).
const rooms = new Map(); // name -> Map(playerId -> {p, presence})
const okRoom = n => n === 'lobby' || /^gp-[a-z]{4}$/.test(n);
const clean = (x, n) => String(x ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, '').trim().slice(0, n);
function cleanPresence(o) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return {};
  if (typeof o.nm === 'string') o.nm = clean(o.nm, 14);
  if (o.room && typeof o.room === 'object') {
    o.room = { c: clean(o.room.c, 4).toUpperCase(), n: clean(o.room.n, 14), p: Math.max(0, Math.min(6, o.room.p | 0)), s: o.room.s === 'playing' ? 'playing' : 'open' };
  }
  return o;
}
const say = (p, obj) => p.send(JSON.stringify(obj));
function roomPeers(name) { const r = rooms.get(name); return r ? [...r.values()].map(v => ({ peer: v.p.id, presence: v.presence })) : []; }
// state changes go out as patches with a key, so a slow connection can merge them and only ever gets the newest state
function broadcast(name, obj, except, key, only) { const r = rooms.get(name); if (!r) return; const s = JSON.stringify(obj); for (const v of r.values()) if (v.p !== except && (!only || only(v))) v.p.send(s, key, obj); }
const isHost = v => v.presence && v.presence.host === 1;
function leave(p, name) {
  const r = rooms.get(name); if (!r || !r.has(p.id)) return;
  r.delete(p.id); p.rooms.delete(name);
  if (r.size === 0) rooms.delete(name); else broadcast(name, { t: 'gone', room: name, peer: p.id }, p);
}
function join(p, name) {
  if (!okRoom(name)) return say(p, { t: 'err', room: name, why: 'bad room' });
  let r = rooms.get(name);
  if (!r) {
    if (name !== 'lobby' && [...rooms.keys()].filter(k => k !== 'lobby').length >= LIMITS.maxGameRooms) return say(p, { t: 'err', room: name, why: 'server full' });
    r = new Map(); rooms.set(name, r);
  }
  if (name !== 'lobby' && !r.has(p.id) && r.size >= LIMITS.maxPerRoom) return say(p, { t: 'err', room: name, why: 'room full' });
  if (!r.has(p.id)) { r.set(p.id, { p, presence: {} }); p.rooms.add(name); }
  say(p, { t: 'joined', room: name, peers: roomPeers(name).filter(x => x.peer !== p.id) });
  broadcast(name, { t: 'pres', room: name, peer: p.id, presence: r.get(p.id).presence }, p);
}
function handle(p, m) {
  const now = Date.now(); p.tokens = Math.min(LIMITS.burst, p.tokens + (now - p.last) / 1000 * LIMITS.ratePerSec); p.last = now;
  if (p.tokens < 1) return; // too fast: drop quietly
  p.tokens -= 1;
  if (!m || typeof m !== 'object') return;
  if (m.t === 'ping') return say(p, { t: 'pong', n: +m.n || 0 });
  if (typeof m.room !== 'string') return;
  if (m.t === 'join') return join(p, m.room);
  if (m.t === 'leave') return leave(p, m.room);
  if (m.t === 'pres') {
    const r = rooms.get(m.room); const me = r && r.get(p.id); if (!me) return;
    const patch = m.patch; if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return;
    const next = { ...me.presence }, keys = Object.keys(patch).slice(0, 12);
    for (const k of keys) { if (patch[k] === null) delete next[k]; else next[k] = patch[k]; }
    const cleaned = cleanPresence(next);
    if (Buffer.byteLength(JSON.stringify(cleaned)) > LIMITS.maxPresence) { if (process.env.TEST_LOG) console.error('too big', m.room, Buffer.byteLength(JSON.stringify(cleaned))); return say(p, { t: 'err', room: m.room, why: 'too big' }); }
    me.presence = cleaned;
    const out = {}; for (const k of keys) out[k] = k in cleaned ? cleaned[k] : null;
    // in a game room, a friend's inputs only matter to the host, who sends everyone the picture
    let only = null;
    if (m.room !== 'lobby' && !isHost(me)) { const r = rooms.get(m.room); for (const v of r.values()) if (isHost(v)) { only = isHost; break; } }
    broadcast(m.room, { t: 'pres', room: m.room, peer: p.id, patch: out }, p, 'p|' + m.room + '|' + p.id, only);
  }
}

// ---------- backup route: event stream or long polling down, batched posts up ----------
const sessions = new Map(); // secret session id -> transport
function httpTransport(p) {
  const tr = { kind: 'poll', sid: token(18), p, q: [], keyed: new Map(), seq: 0, sse: null, blocked: false, poll: null, seen: Date.now(), dead: false };
  tr.send = (s, key, obj) => {
    if (tr.dead) return;
    if (!key) tr.keyed.clear(); // keep order: a newer state never jumps ahead of a join or leave
    else { const it = tr.keyed.get(key); if (it) { mergeInto(it, s, obj); return; } }
    const it = { seq: ++tr.seq, s, key, obj }; tr.q.push(it); if (key) tr.keyed.set(key, it);
    if (tr.q.length > LIMITS.maxQueue) { tr.kick(); detach(p, tr); return; }
    if (tr.sse) flushSse(tr); else if (tr.poll) answerPoll(tr);
  };
  tr.kick = () => {
    if (tr.dead) return; tr.dead = true; sessions.delete(tr.sid);
    try { tr.sse && tr.sse.end(); } catch {}
    if (tr.poll) { clearTimeout(tr.poll.timer); try { tr.poll.res.writeHead(404); tr.poll.res.end(); } catch {} }
    tr.sse = null; tr.poll = null;
  };
  sessions.set(tr.sid, tr);
  return tr;
}
// a waiting patch takes in the newer one, so nothing is lost and only one message goes
function mergeInto(it, s, obj) {
  if (it.obj && obj && it.obj.patch && obj.patch) { it.obj = { ...obj, patch: { ...it.obj.patch, ...obj.patch } }; it.s = JSON.stringify(it.obj); }
  else { it.s = s; it.obj = obj; }
}
function flushSse(tr) {
  while (tr.sse && !tr.blocked && tr.q.length) {
    const it = tr.q.shift(); if (it.key && tr.keyed.get(it.key) === it) tr.keyed.delete(it.key);
    if (!tr.sse.write('data: ' + it.seq + ' ' + it.s + '\n\n')) { tr.blocked = true; const res = tr.sse; res.once('drain', () => { if (tr.sse === res) { tr.blocked = false; flushSse(tr); } }); }
  }
}
function answerPoll(tr) {
  const pend = tr.poll; if (!pend || !tr.q.length) return;
  tr.poll = null; clearTimeout(pend.timer);
  for (const it of tr.q) if (it.key && tr.keyed.get(it.key) === it) tr.keyed.delete(it.key);
  pend.res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store, no-transform' });
  pend.res.end(tr.q.map(it => it.seq + ' ' + it.s).join('\n'));
  tr.seen = Date.now();
}
function readBody(req, max) {
  return new Promise((res, rej) => {
    let n = 0; const parts = [];
    req.on('data', c => { if (n > max) return; n += c.length; if (n > max) rej(new Error('too big')); else parts.push(c); });
    req.on('end', () => res(Buffer.concat(parts).toString('utf8'))); req.on('error', rej);
  });
}
const opens = new Map(); // ip -> {n, t}
function openAllowed(ip) { const now = Date.now(); let o = opens.get(ip); if (!o || now - o.t > 60000) { o = { n: 0, t: now }; opens.set(ip, o); } return ++o.n <= LIMITS.opensPerMin; }
function jsonRes(res, code, obj) { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); }
async function backup(req, res, url, p) {
  if (!sameOrigin(req)) { res.writeHead(403); return res.end(); }
  if (p === '/rt/open' && req.method === 'POST') {
    if (!openAllowed(ipOf(req))) return jsonRes(res, 429, { why: 'too many tries' });
    const pl = claim(req, url); if (!pl) return jsonRes(res, 503, { why: 'server busy' });
    const tr = httpTransport(pl); attach(pl, tr);
    return jsonRes(res, 200, { sid: tr.sid });
  }
  const tr = sessions.get(url.searchParams.get('sid') || '');
  if (!tr || tr.dead) { res.writeHead(404, { 'cache-control': 'no-store' }); return res.end(); }
  tr.seen = Date.now();
  if (p === '/rt/stream' && req.method === 'GET') {
    if (tr.sse) try { tr.sse.end(); } catch {}
    if (tr.poll) { clearTimeout(tr.poll.timer); tr.poll.res.writeHead(204); tr.poll.res.end(); tr.poll = null; }
    tr.kind = 'stream';
    req.socket.setNoDelay(true); req.socket.setTimeout(0);
    // no-transform and identity ask proxies not to compress or hold the stream; the padding pushes it past a first buffer
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', 'content-encoding': 'identity', 'x-accel-buffering': 'no', connection: 'keep-alive' });
    res.write(':' + ' '.repeat(2048) + '\n\nretry: 3000\n\n');
    tr.sse = res; tr.blocked = false; flushSse(tr);
    const ka = setInterval(() => { try { res.write(':\n\n'); } catch {} }, 15000);
    const done = () => { clearInterval(ka); if (tr.sse === res) { tr.sse = null; tr.seen = Date.now(); } };
    req.on('close', done); res.on('error', done);
    return;
  }
  if (p === '/rt/poll' && req.method === 'GET') {
    if (tr.sse) { try { tr.sse.end(); } catch {} tr.sse = null; }
    tr.kind = 'poll';
    const ack = +url.searchParams.get('ack') || 0;
    while (tr.q.length && tr.q[0].seq <= ack) tr.q.shift();
    if (tr.poll) { clearTimeout(tr.poll.timer); tr.poll.res.writeHead(204); tr.poll.res.end(); }
    const pend = { res, timer: setTimeout(() => { if (tr.poll === pend) { tr.poll = null; tr.seen = Date.now(); res.writeHead(204, { 'cache-control': 'no-store' }); res.end(); } }, LIMITS.pollHoldMs) };
    tr.poll = pend;
    req.on('close', () => { if (tr.poll === pend) { clearTimeout(pend.timer); tr.poll = null; tr.seen = Date.now(); } });
    answerPoll(tr);
    return;
  }
  if (p === '/rt/send' && req.method === 'POST') {
    let body; try { body = await readBody(req, LIMITS.maxBatch); } catch { res.writeHead(413, { connection: 'close' }); res.end(); res.on('finish', () => req.destroy()); return; }
    let list; try { list = JSON.parse(body); } catch { res.writeHead(400); return res.end(); }
    if (!Array.isArray(list)) { res.writeHead(400); return res.end(); }
    if (tr.p.tr === tr) for (const m of list.slice(0, LIMITS.maxBatchMsgs)) handle(tr.p, m);
    res.writeHead(204, { 'cache-control': 'no-store' }); return res.end();
  }
  if (p === '/rt/close' && req.method === 'POST') {
    // keep=1 only drops this session (the page is switching route); otherwise the player has left
    const pl = tr.p; tr.kick(); detach(pl, tr, url.searchParams.get('keep') !== '1');
    res.writeHead(204); return res.end();
  }
  res.writeHead(405); res.end();
}
// close backup sessions that nothing is attached to any more
setInterval(() => {
  const now = Date.now();
  for (const tr of [...sessions.values()]) if (!tr.sse && !tr.poll && now - tr.seen > LIMITS.idleMs) { const pl = tr.p; tr.kick(); detach(pl, tr); }
  for (const [ip, o] of opens) if (now - o.t > 60000) opens.delete(ip);
}, 5000).unref();
// a heartbeat on every route, so a client can tell a quiet line from a dead one
setInterval(() => { const s = JSON.stringify({ t: 'hb' }); for (const p of players.values()) p.send(s, 'hb'); }, LIMITS.heartbeatMs).unref();
setInterval(() => { for (const p of players.values()) if (p.tr && p.tr.tick) p.tr.tick(); }, 25).unref();

// ---------- static files and health ----------
function health(res) {
  const c = { ws: 0, stream: 0, poll: 0, reconnecting: 0 };
  for (const p of players.values()) { if (!p.tr) c.reconnecting++; else c[p.tr.kind]++; }
  res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ ok: true, build: BUILD, uptime: Math.round((Date.now() - started) / 1000), players: c, rooms: Math.max(0, rooms.size - (rooms.has('lobby') ? 1 : 0)) }));
}
async function route(req, res) {
  let url, p;
  try { url = new URL(req.url, 'http://x'); p = decodeURIComponent(url.pathname); } catch { res.writeHead(400); return res.end(); }
  if (p === '/health') return health(res);
  if (p.startsWith('/rt/')) return backup(req, res, url, p);
  if (p === '/' || p === '') p = '/index.html';
  const file = path.normalize(path.join(PUBLIC, p));
  if (!file.startsWith(PUBLIC + path.sep)) { res.writeHead(403); return res.end(); }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('Not found'); }
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, {
      'content-type': TYPES[ext] || 'application/octet-stream',
      'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=604800',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    });
    fs.createReadStream(file).pipe(res);
  });
}
const held = fn => (...a) => { const w = WAKE_UNTIL - Date.now(); if (w > 0) setTimeout(() => fn(...a), w); else fn(...a); };
const server = http.createServer(held((req, res) => { route(req, res).catch(() => { try { res.writeHead(500); res.end(); } catch {} }); }));
server.keepAliveTimeout = 65000; server.headersTimeout = 70000;

// ---------- WebSocket route ----------
// Message compression is off: it saves little on these small messages and some proxies handle it badly.
const wss = new WebSocketServer({ noServer: true, maxPayload: LIMITS.maxMessage, perMessageDeflate: false });
server.on('upgrade', held((req, socket, head) => {
  let url; try { url = new URL(req.url, 'http://x'); } catch { return socket.destroy(); }
  if (url.pathname !== '/ws' || !sameOrigin(req)) { socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); return socket.destroy(); }
  wss.handleUpgrade(req, socket, head, ws => {
    const p = claim(req, url);
    if (!p) { ws.close(1013, 'busy'); return; }
    // while this player's line is backed up, state patches wait and merge instead of piling up
    const held = new Map();
    const flush = () => { if (ws.readyState !== 1) return; for (const it of held.values()) ws.send(it.s); held.clear(); };
    const tr = { kind: 'ws', held,
      send: (s, key, obj) => {
        if (ws.readyState !== 1) return;
        if (key && (held.size || ws.bufferedAmount > LIMITS.wsBacklog)) { const it = held.get(key); if (it) mergeInto(it, s, obj); else held.set(key, { s, obj }); return; }
        if (held.size) flush();
        ws.send(s);
      },
      tick: () => { if (held.size && ws.bufferedAmount <= LIMITS.wsBacklog) flush(); },
      kick: () => { try { ws.close(4000, 'replaced'); } catch {} } };
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('message', (data, isBinary) => { if (isBinary || p.tr !== tr) return; let m; try { m = JSON.parse(data); } catch { return; } handle(p, m); });
    // closing the page (1000/1001) leaves at once; a lost connection keeps the seat for a short while
    ws.on('close', code => detach(p, tr, code === 1000 || code === 1001));
    ws.on('error', () => {});
    attach(p, tr);
  });
}));
// drop WebSocket connections that stopped answering (closed laptop, lost signal)
setInterval(() => { for (const ws of wss.clients) { if (!ws.isAlive) { ws.terminate(); continue; } ws.isAlive = false; try { ws.ping(); } catch {} } }, 20000).unref();

server.listen(PORT, () => console.log(`Ghostprint ${BUILD} is running on port ${PORT}`));
process.on('SIGTERM', () => { for (const tr of [...sessions.values()]) tr.kick(); wss.close(); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); });
