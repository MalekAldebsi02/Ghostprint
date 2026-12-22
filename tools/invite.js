/* Ghostprint public build: join a room straight from an invite link (?room=ABCD), copy or share that link from the lobby,
   and tell a player when a code has no room behind it. */
(function(){
 'use strict';
 const $=id=>document.getElementById(id);
 const code=(new URLSearchParams(location.search).get('room')||'').toUpperCase().replace(/[^A-Z]/g,'').slice(0,4);
 if(code.length===4){let tries=0;const t=setInterval(()=>{tries++;const b=$('bJoin'),c=$('code');if(b&&c&&!b.disabled){clearInterval(t);c.value=code;b.click();history.replaceState(null,'',location.pathname)}if(tries>80)clearInterval(t)},250)}
 const note=msg=>{const e=$('toast');if(!e)return;e.textContent=msg;e.classList.add('on');setTimeout(()=>e.classList.remove('on'),3500)};
 // the lobby's invite button copies a link that opens the room directly
 const copy=$('bCopy');
 if(copy){copy.textContent='Copy invite link';copy.onclick=async()=>{const c=($('lobCode')||{}).textContent||'';const url=location.origin+location.pathname+'?room='+c.trim();
  try{if(navigator.share&&matchMedia('(pointer:coarse)').matches){await navigator.share({title:'Ghostprint',text:'Join my Ghostprint room',url});return}}catch(e){}
  try{await navigator.clipboard.writeText(url);note('Invite link copied')}catch(e){window.prompt('Copy this invite link',url)}}}
 // a code with nobody hosting behind it
 let since=0;
 setInterval(()=>{const st=window.__gpState&&window.__gpState();if(!st||st.mode!=='client'||!st.cl){since=0;return}
  if(st.cl.hostSeen){since=-1;return}if(since<0)return;if(!since){since=Date.now();return}
  if(Date.now()-since>4500){since=0;const l=$('bLeaveLob');if(l)l.click();note('No room with that code is open. Check the 4 letters with your friend.')}},500);
})();
