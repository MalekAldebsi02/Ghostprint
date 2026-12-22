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

## Limits built into the server

6 players per room, 120 rooms and 300 connections in total (12 per network address), 6 KB per message, about 60 messages a second per player, room codes of 4 letters only, and cleaned player names. Players who lose their connection are dropped after about 40 seconds. These can be raised with the environment variables `MAX_CONNECTIONS`, `MAX_PER_IP` and `MAX_ROOMS`.

## Updating the game

`public/index.html` is built from the game page with `python3 tools/build.py path/to/index.html`. The script keeps the game as it is and adds the room connection (`tools/net.js`) and the invite link helper (`tools/invite.js`). Upload the new `public/index.html` to GitHub and Render redeploys by itself.

The fonts (Pixelify Sans and Nunito) are bundled in `public/fonts` under the SIL Open Font License.
