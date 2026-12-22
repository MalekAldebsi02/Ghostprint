/* Ghostprint public build: a small stand-in for the room feature the game uses, carried by this site's own server over WebSocket. */
(function(){
 'use strict';
 const rooms=new Map(); // name -> {peers:Map(id->presence), subs:Set, errs:Set, mine:{}, open:bool, wait:{res,rej}|null}
 let ws=null,myId=null,helloWait=[],delay=600;
 function list(name){const r=rooms.get(name);if(!r)return[];return[...r.peers].map(([peer,presence])=>({peer,kind:'viewer',presence:presence||{},isMe:peer===myId,sameTab:peer===myId}))}
 function emit(name){const r=rooms.get(name);if(!r)return;const peers=list(name);for(const f of r.subs){try{f({peers})}catch(e){setTimeout(()=>{throw e})}}}
 function send(o){if(ws&&ws.readyState===1)ws.send(JSON.stringify(o))}
 function connect(){
  const u=(location.protocol==='https:'?'wss://':'ws://')+location.host+'/ws';
  try{ws=new WebSocket(u)}catch(e){setTimeout(connect,delay);return}
  ws.onmessage=e=>{let m;try{m=JSON.parse(e.data)}catch(_){return}
   if(m.t==='hello'){myId=m.id;delay=600;const w=helloWait;helloWait=[];w.forEach(f=>f());
    // after a reconnect, come back into every room with the same state
    for(const [name,r] of rooms){if(r.open){send({t:'join',room:name});if(Object.keys(r.mine).length)send({t:'pres',room:name,patch:r.mine})}}}
   else if(m.t==='joined'){const r=rooms.get(m.room);if(!r)return;r.peers.clear();for(const p of m.peers||[])r.peers.set(p.peer,p.presence||{});r.peers.set(myId,r.mine);if(r.wait){r.wait.res();r.wait=null}emit(m.room)}
   else if(m.t==='pres'){const r=rooms.get(m.room);if(!r||m.peer===myId)return;r.peers.set(m.peer,m.presence||{});emit(m.room)}
   else if(m.t==='gone'){const r=rooms.get(m.room);if(!r)return;r.peers.delete(m.peer);emit(m.room)}
   else if(m.t==='err'){const r=rooms.get(m.room);if(r&&r.wait){r.wait.rej(new Error(m.why||'refused'));r.wait=null;rooms.delete(m.room)}}};
  ws.onclose=()=>{myId=null;for(const [name,r] of rooms){r.peers.clear();emit(name)}setTimeout(connect,delay);delay=Math.min(8000,delay*1.7)};
  ws.onerror=()=>{};
 }
 function ready(){return new Promise((res,rej)=>{if(myId&&ws&&ws.readyState===1)return res();helloWait.push(res);setTimeout(()=>rej(new Error('server not reachable')),8000)})}
 function api(name){return{
  presence(patch){const r=rooms.get(name);if(!r)return Promise.reject(new Error('left'));if(!patch||typeof patch!=='object')return Promise.resolve();
   const next={...r.mine};for(const k in patch){if(patch[k]===null)delete next[k];else next[k]=patch[k]}r.mine=next;r.peers.set(myId||'me',next);send({t:'pres',room:name,patch});emit(name);return Promise.resolve()},
  onPeers(fn,onErr){const r=rooms.get(name);if(!r)return()=>{};r.subs.add(fn);if(onErr)r.errs.add(onErr);setTimeout(()=>{if(r.subs.has(fn))fn({peers:list(name)})},0);return()=>{r.subs.delete(fn);if(onErr)r.errs.delete(onErr)}},
  async leave(){const r=rooms.get(name);if(!r)return;r.open=false;rooms.delete(name);send({t:'leave',room:name})},
  async join(n){return open(String(n))}}}
 async function open(name){
  await ready();
  let r=rooms.get(name);if(r&&r.open)return api(name);
  r={peers:new Map(),subs:new Set(),errs:new Set(),mine:{},open:true,wait:null};rooms.set(name,r);
  await new Promise((res,rej)=>{r.wait={res,rej};send({t:'join',room:name});setTimeout(()=>{if(r.wait){r.wait=null;rooms.delete(name);rej(new Error('no answer'))}},6000)});
  return api(name);
 }
 connect();
 window.claude={use:async n=>n==='room'?open('lobby'):null};
})();
