<div align="center">
  <img src="./assets/icon.jpg" alt="Stremio Discord Watch Party" width="180" style="border-radius: 24px;" />
  <h1>Stremio Discord Watch Party</h1>
  <p><strong>Watch Stremio movies, series, and torrents together inside a Discord Activity — with automatic cloning of the host's Stremio profile, addons, and library.</strong></p>

  <p>
    <a href="https://stremio-discord-watch-party-addon.onrender.com/configure"><strong>Configure &amp; Install Stremio Addon</strong></a>
    •
    <a href="#for-viewers">For Viewers</a>
    •
    <a href="#for-hosts-using-your-own-stremio">For Hosts</a>
    •
    <a href="#self-hosting">Self-Hosting</a>
  </p>
</div>

---

## Features

- **Stremio-Style Interface**:
  - **Board**: *Continue Watching* rail + catalog rows from your installed addons.
  - **Discover**: Filter by Movies/Series and any addon catalog with pagination.
  - **Library**: Clones the host's Stremio Library (All / Movies / Series) for the duration of the session.
  - **Detail View**: Blurred backdrop hero, ratings, Season tabs, Episode list, and Streams panel.
- **Custom Stremio-Style Player**:
  - Timeline scrubber, `-10s` / `+10s`, volume, playback speed (`1x`–`2x`), **Next Episode**, **Fullscreen (`F`)**, and **Subtitles (`CC`)** pulled from Stremio subtitle addons (with `.srt` → WebVTT conversion and room sync).
- **Zero-Login Host Addon & Library Cloning**:
  - Running `bridge.mjs` on your PC automatically reads your local Stremio session (without sending your `authKey` over the network) and clones your **profile**, **all installed addons** (Torrentio, OpenSubtitles, MediaFusion, etc.), and **Library** into the Discord room until you disconnect.
- **Synced Watch-Together Playback**: Play, pause, seek, and subtitles stay synchronized across everyone in the Discord voice channel.
- **Browser-Safe Torrent Streaming**: Streams torrents via your local Stremio server (`127.0.0.1:11470`) with automatic HLS transcoding for MKV/HEVC/AC3 files.
- **Installable Stremio Addon**: Adds a **"Host Watch Party in Discord"** button inside your desktop/web Stremio app.

---

## For Viewers

**Zero setup required.**

1. Join a Discord voice channel where the Activity is running.
2. Click **Join Activity**.
3. Wait for the host to pick a movie or episode — their cloned addons, playback, and subtitles sync automatically!

---

## For Hosts (Using Your Own Stremio)

### Step 1: Get Your Room Key & Command Inside Discord
1. Open the Activity in your Discord voice channel and click **Link Stremio & Bridge** (or the profile icon in the bottom-left sidebar).
2. A **Room Key** is generated automatically — click **Copy Cmd**.

### Step 2: Run the Local Stremio Bridge
Make sure **Stremio** is open on your PC, then paste and run the copied 1-line command in Command Prompt / Terminal (requires [Node.js 22+](https://nodejs.org/)):

```bash
curl -sL https://stremio-discord-watch-party-addon.onrender.com/download/bridge.mjs -o bridge.mjs && node bridge.mjs --room=YOUR_ROOM_KEY --server=https://stremio-discord-watch-party-addon.onrender.com
```

Keep that terminal window open while hosting. `bridge.mjs` will automatically sync your Stremio profile, installed addons, and library to the room.

*(Optional: If you want a **"Host Watch Party in Discord"** button inside your Stremio app too, copy the **Addon** URL from the modal or open [`/configure`](https://stremio-discord-watch-party-addon.onrender.com/configure) and click **Install in Stremio**.)*

### Step 3: Link & Watch
1. Back in Discord, click **Link Bridge to Room** in the modal.
2. Everyone in the voice channel will immediately see your cloned addons & library and watch in sync. When you close `bridge.mjs`, your cloned session is wiped from memory.

---

## Self-Hosting

### 1. Clone & Configure
```bash
git clone https://github.com/roi-thhh/Stremio-discord-watch-party-addon.git
cd Stremio-discord-watch-party-addon
npm install
cp .env.example .env
```

Set your credentials from the [Discord Developer Portal](https://discord.com/developers/applications) in `.env`:
```env
DISCORD_CLIENT_ID=your_discord_client_id
DISCORD_CLIENT_SECRET=your_discord_client_secret
PORT=3000
STREMIO_SERVER_URL=http://127.0.0.1:11470
```

### 2. Run Locally or Deploy with Docker / Render
```bash
# Development
npm run dev

# Production
npm run build
npm start
```

Deploy directly to **Render** using [`render.yaml`](./render.yaml) and [`Dockerfile`](./Dockerfile). To keep Render's free tier awake and avoid cold-start `502`s, ping `GET /health` every 5–10 minutes with a free uptime monitor.

### 3. Discord Developer Portal Setup
1. Enable **Activities** under **Activities → Settings**.
2. Under **Activities → URL Mappings**, map `/` to your `https://...` server URL.
