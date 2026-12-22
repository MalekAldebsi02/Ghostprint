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
rep("note.textContent='Online rooms are not available in this view. Friends need to open this page signed in to Claude, from an invite in Share. Practice works everywhere.'",
    "note.textContent='The game server cannot be reached right now. Practice still works, and online play comes back when it reconnects.'")
# the room stand-in runs before the game, the invite helper after it
net = open(os.path.join(here, 'net.js'), encoding='utf-8').read()
inv = open(os.path.join(here, 'invite.js'), encoding='utf-8').read()
i = s.rindex('<script>')
s = s[:i] + '<script>' + net + '</script>\n' + s[i:]
j = s.rindex('</script>') + len('</script>')
s = s[:j] + '\n<script>' + inv + '</script>' + s[j:]
if 'claude-share' in s or 'fonts.googleapis' in s: sys.exit('build: Claude-only parts left')
out = os.path.join(here, '..', 'public', 'index.html')
open(out, 'w', encoding='utf-8').write(s)
print('wrote', os.path.normpath(out), len(s), 'bytes')
