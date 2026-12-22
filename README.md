# Ghostprint

Ghostprint is an online arena game where every player is invisible. You find each other by the traces you leave: footprints in sand, ripples in water, rustling grass, bumps into walls, and the flash of every shot or power. Up to 6 players per room, with bots to fill empty seats, 12 heroes and a Random pick.

This folder is the public version: one small Node.js app that serves the game and carries the online rooms. Anyone with the link can play, with no account.

## Try it on your computer

1. Install Node.js 18 or newer.
2. In this folder run `npm install`, then `npm start`.
3. Open http://localhost:10000 in two browser windows. Host a room in one and join it from the other.

## Put it online on Render (free plan)

Render deploys from a GitHub repository, so the steps are: put this folder on GitHub, then point Render at it.

1. **GitHub:** sign in at github.com (or create a free account). Create a new repository, for example `ghostprint`. On its page choose **Add file > Upload files**, drag in everything from this folder except `node_modules` (keep the `public` and `tools` folders as they are), and press **Commit changes**.
   The file `.gitignore` starts with a dot, so your computer may hide it and the upload may leave it out. It only tells Git to skip `node_modules` and log files, so the game works without it. To add it, turn on hidden files (on Windows: View > Show > Hidden items; on a Mac: Cmd+Shift+.) and upload it too, or choose **Add file > Create new file** on GitHub, name it `.gitignore`, and type the two lines `node_modules/` and `*.log`.
2. **Render:** sign up at render.com with your GitHub account. Choose **New > Blueprint**, pick the `ghostprint` repository, and confirm. The included `render.yaml` sets everything: a free Node web service in Frankfurt, `npm install` to build, `node server.js` to start.
   If you'd rather fill the form by hand, choose **New > Web Service**, pick the repository, and set: Language **Node**, Region **Frankfurt (EU Central)**, Build command `npm install`, Start command `node server.js`, Instance type **Free**.
3. Wait for the first build to finish (a few minutes). Your game is then at `https://<your-service-name>.onrender.com`. Share that link.

### Inviting friends

Open your link, press **Host online room**, then **Copy invite link** in the room. Friends who open that link land straight in your room. They can also open the main link and type the 4-letter code.

## Things to know on the free plan

- **It sleeps when idle.** After 15 minutes with no visitors the server stops, and the next visit takes about a minute to wake it. Open the link a minute before you play.
- **Hours and traffic.** The free plan gives 750 running hours a month, enough for one service that is awake all month. Online play sends a steady stream of updates, so a long full room uses a fair amount of the plan's outgoing bandwidth. If the free bandwidth runs out, Render pauses the service until the next month unless you add a payment method.
- **Delay.** The server runs in Frankfurt. Each player's own moves show at once; shots and powers travel through the server and the host's browser, so they arrive a little later for others.
- **The host's browser runs the match.** If the host closes the page, the room ends for everyone.
- **Rooms are kept in memory only.** Nothing is saved: no accounts, no names on disk, no chat. A restart ends any rooms in play.

## How players connect

The page first tries a WebSocket, the fastest route. Some networks and proxies block those, so if it doesn't open within a few seconds the page switches to a backup route over plain HTTPS: an event stream for messages coming down and small batched posts going up. If something holds the event stream back too, it falls back to long polling. Players on any route share the same rooms.

The note under **Join** on the title screen says where things stand: connecting, waking the server, connected, connected on the backup route, or can't reach the server (with a short reason). The page keeps trying in the background and switches the online buttons on as soon as it connects, with no reload. A player whose line drops keeps their seat for about 15 seconds and comes back into the same match.

In a match, the game menu (☰) shows the connection: fast or backup route, the ping to the server, how many times it reconnected and, for friends, how many updates a second arrive from the host. If the line drops, a note says it is reconnecting instead of the picture freezing.

To see what the server is doing, open `https://<your-service-name>.onrender.com/health`. It shows the build version (so you can tell a new upload is live), how long it has been running, how many players are on each route, and how many rooms are open. It shows nothing about who the players are.

## Limits built into the server

6 players per room, 120 rooms and 300 players in total (40 per network address, so friends on one phone network or wifi are fine), 6 KB per message and 16 KB per backup-route post, about 60 messages a second per player, 30 new backup-route sessions a minute per address, room codes of 4 letters only, and cleaned player names. Requests from other websites' pages are refused. These can be changed with the environment variables `MAX_CONNECTIONS`, `MAX_PER_IP` and `MAX_ROOMS`.

## Uploading a new version through GitHub's website

1. Unzip `ghostprint-public.zip` on your computer.
2. On your repository's page choose **Add file > Upload files**.
3. Drag in everything from the unzipped folder: `server.js`, `package.json`, `package-lock.json`, `render.yaml`, `README.md`, `.gitignore`, and the `public` and `tools` folders whole. GitHub keeps the folders and replaces the files that have the same name. Don't drag in `node_modules` if you have one.
4. Press **Commit changes**. Render redeploys by itself, and `/health` shows the new build number a minute or two later.

If the repository holds files ending in `.txt` that should be `.js` or `.html` (for example `server.txt` or `public/index.txt`), they are left over from an upload that renamed them. Open each one on GitHub, choose the **⋯** menu, then **Delete file**, and commit. The game doesn't use them.

## Updating the game

`public/index.html` is built from the game page with `python3 tools/build.py path/to/index.html`. The script keeps the game as it is and adds the room connection (`tools/net.js`) and the invite link helper (`tools/invite.js`). Upload the changed files to GitHub (on the file's page, the pencil or **Add file > Upload files** replaces it) and Render redeploys by itself. After a minute or two, `/health` shows the new build version.

The fonts (Pixelify Sans and Nunito) are bundled in `public/fonts` under the SIL Open Font License.
