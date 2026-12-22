// Ghostprint server: serves the game page and relays online rooms over WebSocket.
// Nothing is written to disk and no personal data is kept: rooms live in memory and vanish when empty.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = +process.env.PORT || 10000;
const PUBLIC = path.join(__dirname, 'public');
const LIMITS = {
  maxConnections: +process.env.MAX_CONNECTIONS || 300, // whole server
  maxPerIp: +process.env.MAX_PER_IP || 12,              // tabs from one address
  maxGameRooms: +process.env.MAX_ROOMS || 120,
  maxPerRoom: 6,                                        // players in a game room
  maxMessage: 6 * 1024,                                 // bytes per message
  maxPresence: 4096,                                    // bytes of one player's state
  ratePerSec: 60, burst: 120,                           // messages per connection
};
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.woff2': 'font/woff2', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8' };

// ---------- static files ----------
const server = http.createServer((req, res) => {
  let p;
  try { p = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { res.writeHead(400); return res.end(); }
  if (p === '/health') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('ok'); }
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
});

// ---------- rooms ----------
// A room holds peers by id; each peer has a small "presence" object the game writes (name, pick, inputs, or the host's snapshot).
const rooms = new Map(); // name -> Map(peerId -> {conn, presence})
const okRoom = n => n === 'lobby' || /^gp-[a-z]{4}$/.test(n);
const clean = (x, n) => String(x ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, '').trim().slice(0, n);
function cleanPresence(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return {};
  if (typeof p.nm === 'string') p.nm = clean(p.nm, 14);
  if (p.room && typeof p.room === 'object') {
    p.room = { c: clean(p.room.c, 4).toUpperCase(), n: clean(p.room.n, 14), p: Math.max(0, Math.min(6, p.room.p | 0)), s: p.room.s === 'playing' ? 'playing' : 'open' };
  }
  return p;
}
// TEST_DELAY_MS adds a delay to every message the server sends, to try the game on a slow connection. Leave it unset when hosting.
const DELAY = +process.env.TEST_DELAY_MS || 0;
const out = (ws, s) => { if (!DELAY) { if (ws.readyState === 1) ws.send(s); return; } setTimeout(() => { if (ws.readyState === 1) ws.send(s); }, DELAY); };
function send(conn, obj) { out(conn.ws, JSON.stringify(obj)); }
function roomPeers(name) { const r = rooms.get(name); return r ? [...r.entries()].map(([id, v]) => ({ peer: id, presence: v.presence })) : []; }
function broadcast(name, obj, except) { const r = rooms.get(name); if (!r) return; const s = JSON.stringify(obj); for (const [id, v] of r) if (id !== except) out(v.conn.ws, s); }
function leave(conn, name) {
  const r = rooms.get(name); if (!r || !r.has(conn.id)) return;
  r.delete(conn.id); conn.rooms.delete(name);
  if (r.size === 0) rooms.delete(name); else broadcast(name, { t: 'gone', room: name, peer: conn.id });
}
function join(conn, name) {
  if (!okRoom(name)) return send(conn, { t: 'err', room: name, why: 'bad room' });
  let r = rooms.get(name);
  if (!r) {
    if (name !== 'lobby' && [...rooms.keys()].filter(k => k !== 'lobby').length >= LIMITS.maxGameRooms) return send(conn, { t: 'err', room: name, why: 'server full' });
    r = new Map(); rooms.set(name, r);
  }
  if (name !== 'lobby' && !r.has(conn.id) && r.size >= LIMITS.maxPerRoom) return send(conn, { t: 'err', room: name, why: 'room full' });
  if (!r.has(conn.id)) { r.set(conn.id, { conn, presence: {} }); conn.rooms.add(name); }
  send(conn, { t: 'joined', room: name, peers: roomPeers(name) });
  broadcast(name, { t: 'pres', room: name, peer: conn.id, presence: {} }, conn.id);
}

// ---------- connections ----------
const wss = new WebSocketServer({ server, maxPayload: LIMITS.maxMessage, perMessageDeflate: { threshold: 1024, zlibDeflateOptions: { level: 1 } } });
let nextId = 1, count = 0;
const perIp = new Map();
wss.on('connection', (ws, req) => {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  if (count >= LIMITS.maxConnections || (perIp.get(ip) || 0) >= LIMITS.maxPerIp) { ws.close(1013, 'busy'); return; }
  count++; perIp.set(ip, (perIp.get(ip) || 0) + 1);
  const conn = { ws, id: 'p' + (nextId++).toString(36) + Math.random().toString(36).slice(2, 6), rooms: new Set(), tokens: LIMITS.burst, last: Date.now(), alive: true };
  send(conn, { t: 'hello', id: conn.id });
  ws.on('pong', () => { conn.alive = true; });
  ws.on('message', (data, isBinary) => {
    const now = Date.now(); conn.tokens = Math.min(LIMITS.burst, conn.tokens + (now - conn.last) / 1000 * LIMITS.ratePerSec); conn.last = now;
    if (conn.tokens < 1) return; // too fast: drop quietly
    conn.tokens -= 1;
    if (isBinary) return;
    let m; try { m = JSON.parse(data); } catch { return; }
    if (!m || typeof m !== 'object' || typeof m.room !== 'string') return;
    if (m.t === 'join') return join(conn, m.room);
    if (m.t === 'leave') return leave(conn, m.room);
    if (m.t === 'pres') {
      const r = rooms.get(m.room); const me = r && r.get(conn.id); if (!me) return;
      const patch = m.patch; if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return;
      const next = { ...me.presence };
      for (const k of Object.keys(patch).slice(0, 12)) { if (patch[k] === null) delete next[k]; else next[k] = patch[k]; }
      const cleaned = cleanPresence(next);
      if (Buffer.byteLength(JSON.stringify(cleaned)) > LIMITS.maxPresence) return send(conn, { t: 'err', room: m.room, why: 'too big' });
      me.presence = cleaned;
      broadcast(m.room, { t: 'pres', room: m.room, peer: conn.id, presence: cleaned }, conn.id);
      return;
    }
  });
  ws.on('close', () => {
    for (const name of [...conn.rooms]) leave(conn, name);
    count--; const n = (perIp.get(ip) || 1) - 1; if (n <= 0) perIp.delete(ip); else perIp.set(ip, n);
  });
  ws.on('error', () => {});
});
// drop connections that stopped answering (closed laptop, lost signal)
const beat = setInterval(() => {
  for (const ws of wss.clients) { if (ws._gpDead) { ws.terminate(); continue; } ws._gpDead = true; ws.ping(); }
}, 20000);
wss.on('connection', ws => ws.on('pong', () => { ws._gpDead = false; }));
wss.on('close', () => clearInterval(beat));

server.listen(PORT, () => console.log(`Ghostprint is running on port ${PORT}`));
process.on('SIGTERM', () => { wss.close(); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); });
