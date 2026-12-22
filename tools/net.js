/* Ghostprint public build: a small stand-in for the room feature the game uses, carried by this site's own server.
   It tries a WebSocket first. Where that is blocked it uses plain HTTPS instead: an event stream down and small
   batched posts up, or long polling if the stream is held back. It keeps trying in the background, and a player who
   drops comes back with the same id and seat. */
(function(){
 'use strict';
 const rooms=new Map(); // name -> {peers:Map(id->presence), subs:Set, mine:{}, open:bool, wait:{res,rej}|null}
 let T=null,myId=null,resume='',helloWait=[],lastIn=0;
 const stats={ping:0,pingAvg:0,reconnects:0,since:Date.now()};
 const st={state:'connecting',reason:'',route:null,retryAt:0};const subs=new Set();
 const sleep=ms=>new Promise(r=>setTimeout(r,ms));
 function setState(state,reason){st.state=state;st.reason=reason||'';for(const f of subs){try{f(st)}catch(e){}}const w=changeWait;changeWait=[];w.forEach(f=>f())}
 let changeWait=[];
 function list(name){const r=rooms.get(name);if(!r)return[];return[...r.peers].map(([peer,presence])=>({peer,kind:'viewer',presence:presence||{},isMe:peer===myId,sameTab:peer===myId}))}
 function emit(name){const r=rooms.get(name);if(!r)return;const peers=list(name);for(const f of r.subs){try{f({peers})}catch(e){setTimeout(()=>{throw e})}}}
 function send(o){if(T&&myId)T.send(o)}

 // ---------- messages from the server, whatever the route ----------
 function onMsg(m){
  lastIn=Date.now();
  if(!m||typeof m!=='object')return;
  if(m.t==='hello'){myId=m.id;resume=m.rt||resume;setState(T&&T.kind==='ws'?'on':'slow');const w=helloWait;helloWait=[];w.forEach(f=>f());
   // after a reconnect, come back into every room with the same state
   for(const [name,r] of rooms){if(r.open){r.sent={};T.send({t:'join',room:name});if(Object.keys(r.mine).length){T.send({t:'pres',room:name,patch:r.mine});for(const k in r.mine)r.sent[k]=JSON.stringify(r.mine[k])}}}}
  else if(m.t==='joined'){const r=rooms.get(m.room);if(!r)return;r.peers.clear();for(const p of m.peers||[])if(p.peer!==myId)r.peers.set(p.peer,p.presence||{});r.peers.set(myId,r.mine);if(r.wait){r.wait.res();r.wait=null}emit(m.room)}
  else if(m.t==='pres'){const r=rooms.get(m.room);if(!r||m.peer===myId)return;
   if(m.patch&&typeof m.patch==='object'){const next={...(r.peers.get(m.peer)||{})};for(const k in m.patch){if(m.patch[k]===null)delete next[k];else next[k]=m.patch[k]}r.peers.set(m.peer,next)}
   else r.peers.set(m.peer,m.presence||{});
   emit(m.room)}
  else if(m.t==='pong'){const rtt=Date.now()-(+m.n||0);if(rtt>=0&&rtt<60000){stats.ping=rtt;stats.pingAvg=stats.pingAvg?Math.round(stats.pingAvg*0.7+rtt*0.3):rtt}}
  else if(m.t==='gone'){const r=rooms.get(m.room);if(!r)return;r.peers.delete(m.peer);emit(m.room)}
  else if(m.t==='err'){const r=rooms.get(m.room);if(r&&r.wait){r.wait.rej(new Error(m.why||'refused'));r.wait=null;rooms.delete(m.room)}}
 }
 const q=()=>resume?'resume='+encodeURIComponent(resume):'';
 async function fetchT(url,opt,ms){const c=new AbortController();const t=setTimeout(()=>c.abort(),ms);try{return await fetch(url,{...opt,signal:c.signal,cache:'no-store'})}finally{clearTimeout(t)}}

 // ---------- route 1: WebSocket ----------
 function tryWs(ms){return new Promise(done=>{
  let ws,ok=false,fin=false;const finish=(t,why)=>{if(fin)return;fin=true;clearTimeout(tm);done(t?{t}:{why})};
  try{ws=new WebSocket((location.protocol==='https:'?'wss://':'ws://')+location.host+'/ws'+(q()?'?'+q():''))}catch(e){return done({why:'live connection not allowed here'})}
  let closed;const closedP=new Promise(r=>closed=r);
  const held=new Map();let hold=null;
  const flush=()=>{hold=null;if(ws.readyState!==1)return;if(ws.bufferedAmount>16384){hold=setTimeout(flush,30);return}for(const o of held.values())ws.send(JSON.stringify(o));held.clear()};
  const t={kind:'ws',
   // while the line is backed up, new state for a room merges into the waiting patch instead of piling up
   send:o=>{if(ws.readyState!==1)return;if(o.t==='pres'&&(held.size||ws.bufferedAmount>16384)){const h=held.get(o.room);if(h)Object.assign(h.patch,o.patch);else held.set(o.room,{t:'pres',room:o.room,patch:{...o.patch}});if(!hold)hold=setTimeout(flush,30);return}if(held.size)flush();ws.send(JSON.stringify(o))},
   close:c=>{try{ws.close(c||4002)}catch(e){}},closed:closedP,bye:()=>{try{ws.close(1000)}catch(e){}}};
  const tm=setTimeout(()=>{try{ws.close()}catch(e){}finish(null,'live connection timed out')},ms);
  ws.onmessage=e=>{let m;try{m=JSON.parse(e.data)}catch(_){return}if(!ok&&m.t==='hello'){ok=true;T=t;finish(t)}if(T===t)onMsg(m)};
  ws.onclose=e=>{if(!ok)finish(null,'live connection closed'+(e&&e.code?' ('+e.code+')':''));else closed(e&&e.code===1013?'server busy':'connection lost')};
  ws.onerror=()=>{};
 })}

 // ---------- route 2: plain HTTPS ----------
 function httpUp(sid,t){
  // posts go one at a time; while one is out, new state for the same room merges into the waiting batch
  let out=[],busy=false,fails=0;
  const flush=async()=>{if(busy||!out.length||t.dead)return;busy=true;const batch=out.splice(0,40);
   try{const r=await fetchT('/rt/send?sid='+sid,{method:'POST',headers:{'content-type':'text/plain'},body:JSON.stringify(batch)},10000);if(r.status===404){t.down('session ended');return}fails=0}
   catch(e){if(++fails>=3){t.down('connection lost');return}out=batch.concat(out)}
   finally{busy=false}
   if(out.length)setTimeout(flush,fails?400:25)};
  return o=>{if(t.dead)return;
   if(o.t==='pres'){for(let i=out.length-1;i>=0;i--){if(out[i].room!==o.room)continue;if(out[i].t==='pres'){Object.assign(out[i].patch,o.patch);flush();return}break}o={t:'pres',room:o.room,patch:{...o.patch}}}
   out.push(o);flush()};
 }
 function lines(t,text){for(const line of String(text).split('\n')){const i=line.indexOf(' ');if(i<1)continue;const seq=+line.slice(0,i);if(!(seq>t.seq))continue;t.seq=seq;let m;try{m=JSON.parse(line.slice(i+1))}catch(e){continue}if(m.t==='hello'&&!t.ok){t.ok=true;T=t;t.ready()}if(T===t)onMsg(m)}}
 async function openSession(){
  let r;try{r=await fetchT('/rt/open'+(q()?'?'+q():''),{method:'POST'},10000)}catch(e){return{why:'backup route unreachable'}}
  if(r.status===429)return{why:'too many tries, waiting'};if(r.status===503)return{why:'server busy'};
  if(!r.ok)return{why:'backup route refused ('+r.status+')'};
  try{return{sid:(await r.json()).sid}}catch(e){return{why:'backup route gave a bad answer'}}
 }
 function makeHttp(sid,kind){
  let closed;const t={kind,sid,seq:0,ok:false,dead:false,closed:new Promise(r=>closed=r)};
  t.send=httpUp(sid,t);
  t.down=why=>{if(t.dead)return;t.dead=true;try{t.es&&t.es.close()}catch(e){}try{t.ac&&t.ac.abort()}catch(e){}if(t.ok)closed(why)};
  t.close=()=>t.down('closed');
  t.bye=()=>{try{navigator.sendBeacon&&navigator.sendBeacon('/rt/close?sid='+sid)}catch(e){}t.down('closed')};
  return t;
 }
 function tryStream(sid,ms){return new Promise(done=>{
  if(typeof EventSource!=='function')return done({why:'no event stream'});
  const t=makeHttp(sid,'stream');let fin=false;const finish=(x)=>{if(fin)return;fin=true;clearTimeout(tm);done(x)};
  t.ready=()=>finish({t});
  const es=new EventSource('/rt/stream?sid='+sid);t.es=es;
  const tm=setTimeout(()=>{t.down('stream held back');finish({why:'event stream held back'})},ms);
  es.onmessage=e=>lines(t,e.data);
  es.onerror=()=>{if(!t.ok){t.down('stream failed');finish({why:'event stream failed'})}else t.down('connection lost')};
 })}
 function tryPoll(sid,ms){return new Promise(done=>{
  const t=makeHttp(sid,'poll');let fin=false;const finish=x=>{if(fin)return;fin=true;clearTimeout(tm);done(x)};
  t.ready=()=>finish({t});
  const tm=setTimeout(()=>{t.down('poll timed out');finish({why:'backup route timed out'})},ms);
  (async()=>{let fails=0;while(!t.dead){
   t.ac=new AbortController();const k=setTimeout(()=>t.ac.abort(),30000);
   try{const r=await fetch('/rt/poll?sid='+sid+'&ack='+t.seq,{signal:t.ac.signal,cache:'no-store'});clearTimeout(k);
    if(r.status===404){t.down('session ended');finish({why:'session ended'});return}
    if(r.status===200)lines(t,await r.text());fails=0}
   catch(e){clearTimeout(k);if(t.dead)return;if(++fails>=3){t.down('connection lost');finish({why:'backup route failed'});return}await sleep(500)}
  }})();
 })}
 let streamWorks=null; // same idea for the event stream: once it was held back here, go straight to polling
 async function tryHttp(){
  let s=await openSession();if(!s.sid)return s;
  let a={why:'event stream held back earlier'};
  if(streamWorks!==false){a=await tryStream(s.sid,4500);if(a.t){streamWorks=true;return a}if(streamWorks===null)streamWorks=false;
  try{fetch('/rt/close?keep=1&sid='+s.sid,{method:'POST'}).catch(()=>{})}catch(e){}
  s=await openSession();if(!s.sid)return s;} // a fresh session, in case the stream swallowed the first messages
  const b=await tryPoll(s.sid,8000);if(b.t)return b;
  return{why:a.why+', then '+b.why};
 }

 // ---------- keep connected ----------
 async function awake(){
  // a sleeping free server holds the first request for up to about a minute while it starts
  const t0=Date.now();let slow=setTimeout(()=>setState('waking'),2500);
  try{while(Date.now()-t0<90000){
   const t1=Date.now();
   try{const r=await fetchT('/health',{},75000);if(r.ok)return{ok:true};if(r.status!==502&&r.status!==503&&r.status!==504)return{why:'server answered '+r.status}}
   catch(e){if(Date.now()-t1<2000)return{why:'no connection to the server'}}
   await sleep(2000)}
   return{why:'the server did not answer'}}
  finally{clearTimeout(slow)}
 }
 let downs=0,wsWorks=null,wsFails=0; // null: not tried yet; true: it worked here; false: blocked here
 async function run(){
  let fails=0;
  for(;;){
   if(st.state==='failed')setState('connecting');
   const aw=await awake();if(!aw.ok){fails++;await wait(fails,aw.why);continue}
   let got=null,why='';
   if(wsFails<3){const r=await tryWs(6000);if(r.t){got=r.t;wsWorks=true;wsFails=0}else{why=r.why;wsFails++}}
   if(!got){const r=await tryHttp();if(r.t)got=r.t;else why=(why?why+'; ':'')+r.why}
   if(!got){fails++;await wait(fails,why);continue}
   fails=0;lastIn=Date.now();
   const watch=setInterval(()=>{if(Date.now()-lastIn>6500&&T)T.close();else if(T&&myId)T.send({t:'ping',n:Date.now()})},2000);
   // on the backup route, try the WebSocket again now and then; if it opens, it takes over without a break
   const up=setInterval(async()=>{if(!T||T.kind==='ws'||upgrading)return;upgrading=true;const r=await tryWsQuiet();upgrading=false;if(r){wsFails=0;const old=T;T=r;old.close&&old.close()}},45000);
   let why2;for(;;){why2=await got.closed;if(T&&T!==got&&!T.dead){got=T;setState('on');continue}break}
   clearInterval(watch);clearInterval(up);stats.reconnects++;
   if(T===got)T=null;myId=null;
   // the server keeps this player's seat for a short while, so the game carries on as if nothing happened;
   // if the line stays down, the rooms empty and the game goes back to the title as usual
   const lost=++downs;setTimeout(()=>{if(!myId&&downs===lost)for(const [name,r] of rooms){r.peers.clear();emit(name)}},14000);
   setState('retrying',why2);await sleep(400);
  }
 }
 let upgrading=false;
 // a WebSocket opened quietly beside the backup route; the server moves this player over when its hello arrives
 function tryWsQuiet(){return new Promise(done=>{let ws,fin=false;const end=v=>{if(fin)return;fin=true;clearTimeout(tm);done(v)};
  try{ws=new WebSocket((location.protocol==='https:'?'wss://':'ws://')+location.host+'/ws'+(q()?'?'+q():''))}catch(e){return done(null)}
  let closed;const closedP=new Promise(r=>closed=r);const t={kind:'ws',closed:closedP,send:o=>{if(ws.readyState===1)ws.send(JSON.stringify(o))},close:c=>{try{ws.close(c||4002)}catch(e){}},bye:()=>{try{ws.close(1000)}catch(e){}}};
  const tm=setTimeout(()=>{try{ws.close()}catch(e){}end(null)},6000);
  ws.onmessage=e=>{let m;try{m=JSON.parse(e.data)}catch(_){return}if(!fin&&m.t==='hello'){end(t);T=t;onMsg(m);return}if(T===t)onMsg(m)};
  ws.onclose=()=>{if(!fin)end(null);else closed('connection lost')};ws.onerror=()=>{}})}
 async function wait(fails,why){const ms=Math.min(15000,1000*Math.pow(1.6,fails));st.retryAt=Date.now()+ms;setState('failed',why);await sleep(ms)}
 addEventListener('pagehide',()=>{if(T)T.bye()});

 // ---------- the room feature the game calls ----------
 function ready(ms){return new Promise((res,rej)=>{if(myId&&T)return res();helloWait.push(res);if(ms)setTimeout(()=>rej(new Error('server not reachable')),ms)})}
 function api(name){return{
  presence(patch){const r=rooms.get(name);if(!r)return Promise.reject(new Error('left'));if(!patch||typeof patch!=='object')return Promise.resolve();
   const next={...r.mine};for(const k in patch){if(patch[k]===null)delete next[k];else next[k]=patch[k]}r.mine=next;r.peers.set(myId||'me',next);
   // send only what changed: a still player or an unchanged name costs nothing
   const out={};let n=0;r.sent=r.sent||{};for(const k in patch){const j=patch[k]===null?'null':JSON.stringify(patch[k]);if(r.sent[k]!==j){out[k]=patch[k];r.sent[k]=j;n++}}
   if(n&&T&&myId)send({t:'pres',room:name,patch:out});else if(n&&!(T&&myId))for(const k in out)delete r.sent[k];
   emit(name);return Promise.resolve()},
  onPeers(fn,onErr){const r=rooms.get(name);if(!r)return()=>{};r.subs.add(fn);setTimeout(()=>{if(r.subs.has(fn))fn({peers:list(name)})},0);return()=>{r.subs.delete(fn)}},
  async leave(){const r=rooms.get(name);if(!r)return;r.open=false;rooms.delete(name);send({t:'leave',room:name})},
  async join(n){return open(String(n),10000)}}}
 async function open(name,ms){
  await ready(ms);
  let r=rooms.get(name);if(r&&r.open)return api(name);
  r={peers:new Map(),subs:new Set(),mine:{},open:true,wait:null};rooms.set(name,r);
  await new Promise((res,rej)=>{r.wait={res,rej};send({t:'join',room:name});setTimeout(()=>{if(r.wait){r.wait=null;rooms.delete(name);rej(new Error('no answer'))}},8000)});
  return api(name);
 }
 // what the title screen says under Join
 function text(){
  switch(st.state){
   case 'on':return 'Connected. Host a room and share its code or invite link, or join one.';
   case 'slow':return 'Connected on the backup route, which is a little slower. Host or join as usual.';
   case 'waking':return 'Waking the game server. After a quiet spell this can take up to a minute.';
   case 'retrying':return 'Connection lost'+(st.reason?' ('+st.reason+')':'')+'. Reconnecting…';
   case 'failed':{const s=Math.max(1,Math.round((st.retryAt-Date.now())/1000));return "Can't reach the game server"+(st.reason?' ('+st.reason+')':'')+'. Trying again in '+s+'s. Practice still works.'}
   default:return 'Connecting to the game server…';
  }
 }
 window.__gpNet={stats,get lastIn(){return lastIn},_drop(){if(T){if(T.kind==='ws')T.close(4001);else T.down('test drop')}},get state(){return st.state},get route(){return T?T.kind:null},get reason(){return st.reason},text,onChange(f){subs.add(f);return()=>subs.delete(f)}};
 window.claude={use:async n=>n==='room'?open('lobby'):null};
 run();
})();
