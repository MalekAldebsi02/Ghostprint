#!/usr/bin/env python3
"""Build public/index.html from the Ghostprint game page.
Usage: python3 tools/build.py path/to/ghostprint/index.html
Keeps the game code as it is and swaps only what needs Claude: rooms, sharing and remote fonts."""
import sys, os, re
src = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(__file__), '..', '..', 'ghostprint', 'index.html')
here = os.path.dirname(os.path.abspath(__file__))
s = open(src, encoding='utf-8').read()
def rep(a, b):
    global s
    if a not in s: sys.exit('build: could not find: ' + a[:70])
    s = s.replace(a, b)
# fonts are bundled with the site
s = re.sub(r'<link rel="preconnect"[^>]*>\s*', '', s)
s = re.sub(r'<link href="https://fonts\.googleapis\.com[^>]*>', '<link rel="stylesheet" href="fonts/fonts.css">', s)
# no Claude share or people controls outside Claude
rep('<claude-people></claude-people><claude-share></claude-share>', '')
s = re.sub(r'claude-share,claude-people\{[^}]*\}\n?', '', s)
s = re.sub(r'<meta name="claude:search" content="([^"]*)">', r'<meta name="description" content="\1">', s)
# the title screen follows the connection: retries in the background, switches the buttons on when it connects,
# and says plainly which state it is in
rep("""(async()=>{
 let t=0;while(!window.claude?.use&&t<40){await new Promise(r=>setTimeout(r,250));t++}
 try{room=window.claude?.use?await window.claude.use('room'):null}catch(e){room=null}
 if(!room){renderOnline('off');return}
 renderOnline('on');
 room.onPeers(ch=>{lobbyPeers=ch.peers;renderOpenRooms()},()=>{room=null;renderOnline('off')});
})();""", """(async()=>{
 const net=window.__gpNet;
 const show=()=>{const on=!!room&&(net.state==='on'||net.state==='slow');$('bHost').disabled=!on;$('bJoin').disabled=!on;const n=$('onlineNote');n.textContent=net.text();n.dataset.net=net.state};
 net.onChange(show);setInterval(()=>{if(net.state==='failed')show()},1000);show();
 for(;;){try{room=await window.claude.use('room');break}catch(e){await new Promise(r=>setTimeout(r,1000))}}
 show();
 room.onPeers(ch=>{lobbyPeers=ch.peers;renderOpenRooms()},()=>{});
})();""")
rep('<p class="note" id="onlineNote">Connecting to online rooms…</p>', '<p class="note" id="onlineNote">Connecting to the game server…</p>')
rep("note.textContent='Online rooms are not available in this view. Friends need to open this page signed in to Claude, from an invite in Share. Practice works everywhere.'",
    "note.textContent='The game server cannot be reached right now. Practice still works.'")
# the room stand-in runs before the game, the invite helper after it
net = open(os.path.join(here, 'net.js'), encoding='utf-8').read()
inv = open(os.path.join(here, 'invite.js'), encoding='utf-8').read()
i = s.rindex('<script>')
s = s[:i] + '<script>' + net + '</script>\n' + s[i:]
j = s.rindex('</script>') + len('</script>')
s = s[:j] + '\n<script>' + inv + '</script>' + s[j:]
if 'claude-share' in s or 'fonts.googleapis' in s or 'signed in to Claude' in s: sys.exit('build: Claude-only parts left')
out = os.path.join(here, '..', 'public', 'index.html')
open(out, 'w', encoding='utf-8').write(s)
print('wrote', os.path.normpath(out), len(s), 'bytes')
