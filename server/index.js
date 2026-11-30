import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getAddons,
  installAddon,
  removeAddon,
  fetchCatalog,
  searchCatalogs,
  fetchMeta,
  fetchStreams,
  fetchSubtitles
} from './addons.js';
import {
  checkStremioServer,
  prepareStreamPlayback,
  proxyStremioRequest,
  proxyExternalRequest,
  proxyImageRequest,
  proxySubtitleRequest
} from './stremioProxy.js';
import { attachSyncServer, setRoomStremioSession, getRoomStremioPublicState } from './sync.js';
import { attachBridgeServer } from './bridgeHub.js';
import { createStremioAddonRouter } from './stremioAddon.js';
import { loginStremioAccount } from './stremioApi.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const isProd = process.env.NODE_ENV === 'production' || process.argv.includes('--prod');

const app = express();
app.set('trust proxy', 1);
app.use(cors());
app.use(express.json());

// Health check endpoint (also useful for keeping Render free tier warm)
app.get('/health', (_req, res) => {
  res.status(200).json({ ok: true, uptime: process.uptime() });
});

// Public config for frontend Discord SDK initialization
app.get('/api/config', (_req, res) => {
  res.json({
    clientId: process.env.DISCORD_CLIENT_ID || '',
    publicUrl: process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || ''
  });
});

// Discord Activity OAuth2 token exchange
app.post('/api/token', async (req, res) => {
  try {
    const { code } = req.body;
    if (!code) return res.status(400).json({ error: 'Missing OAuth code' });

    const response = await fetch('https://discord.com/api/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: process.env.DISCORD_CLIENT_ID || '',
        client_secret: process.env.DISCORD_CLIENT_SECRET || '',
        grant_type: 'authorization_code',
        code
      })
    });

    const data = await response.json();
    if (!response.ok) return res.status(response.status).json(data);
    res.json({ access_token: data.access_token });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Local / Bridged Stremio server health
app.get('/api/stremio/status', async (req, res) => {
  res.json(await checkStremioServer(String(req.query.room || '')));
});

// Installable Stremio Addon (/configure, /manifest.json, /:config/stream/..., /queue)
app.use(createStremioAddonRouter());

// Ephemeral Host Stremio Account cloning per room (wiped on disconnect)
app.get('/api/room/stremio-state', (req, res) => {
  const room = String(req.query.room || '');
  res.json(getRoomStremioPublicState(room));
});

app.post('/api/room/stremio-login', async (req, res) => {
  try {
    const { roomId, email, password, authKey } = req.body;
    if (!roomId) return res.status(400).json({ error: 'roomId is required' });
    const session = await loginStremioAccount({ email, password, authKey });
    const state = setRoomStremioSession(String(roomId), session);
    res.json(state);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/room/stremio-disconnect', (req, res) => {
  const { roomId } = req.body || {};
  if (!roomId) return res.status(400).json({ error: 'roomId is required' });
  const state = setRoomStremioSession(String(roomId), null);
  res.json(state);
});

// Addon management
app.get('/api/addons', async (req, res) => {
  try {
    res.json({ addons: await getAddons(String(req.query.room || '')) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/addons', async (req, res) => {
  try {
    const { manifestUrl } = req.body;
    if (!manifestUrl) return res.status(400).json({ error: 'manifestUrl is required' });
    const addon = await installAddon(manifestUrl);
    res.json({ addon });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/addons/:id', async (req, res) => {
  try {
    const addons = await removeAddon(req.params.id);
    res.json({ addons });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Stremio Addon Protocol endpoints
app.get('/api/catalog', async (req, res) => {
  try {
    const { room, addonId, type, id, extra } = req.query;
    const data = await fetchCatalog({ roomId: String(room || ''), addonId, type, id, extra });
    res.json(data);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.get('/api/search', async (req, res) => {
  try {
    const q = (req.query.q || '').trim();
    if (!q) return res.json({ metas: [] });
    const data = await searchCatalogs({ roomId: String(req.query.room || ''), query: q });
    res.json(data);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.get('/api/meta', async (req, res) => {
  try {
    const { room, type, id } = req.query;
    const data = await fetchMeta({ roomId: String(room || ''), type, id });
    res.json(data);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.get('/api/streams', async (req, res) => {
  try {
    const { room, type, id } = req.query;
    const data = await fetchStreams({ roomId: String(room || ''), type, id });
    res.json(data);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.get('/api/subtitles', async (req, res) => {
  try {
    const { room, type, id } = req.query;
    const data = await fetchSubtitles({ roomId: String(room || ''), type, id });
    res.json(data);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// Prepare stream playback (torrent -> local Stremio server / HLS)
app.post('/api/play/prepare', async (req, res) => {
  try {
    const result = await prepareStreamPlayback(req.body);
    res.json(result);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// Stream & HLS proxies (for Discord Activity /.proxy/ CSP compatibility)
app.use('/proxy/r/:roomKey', (req, res) => {
  proxyStremioRequest(req, res, req.params.roomKey).catch((err) => {
    if (!res.headersSent) res.status(502).json({ error: err.message });
  });
});

app.use('/proxy/stremio', (req, res) => {
  proxyStremioRequest(req, res).catch((err) => {
    if (!res.headersSent) res.status(502).json({ error: err.message });
  });
});

app.get('/proxy/external', (req, res) => {
  proxyExternalRequest(req, res).catch((err) => {
    if (!res.headersSent) res.status(502).json({ error: err.message });
  });
});

app.get('/proxy/image', (req, res) => {
  proxyImageRequest(req, res).catch(() => {
    if (!res.headersSent) res.status(502).end();
  });
});

app.get('/proxy/subtitle', (req, res) => {
  proxySubtitleRequest(req, res).catch(() => {
    if (!res.headersSent) res.status(502).end();
  });
});

const server = http.createServer(app);
const syncWss = attachSyncServer();
const bridgeWss = attachBridgeServer();

server.on('upgrade', (request, socket, head) => {
  const pathname = new URL(request.url, 'http://localhost').pathname;
  if (pathname === '/ws') {
    syncWss.handleUpgrade(request, socket, head, (ws) => {
      syncWss.emit('connection', ws, request);
    });
  } else if (pathname === '/bridge-ws') {
    bridgeWss.handleUpgrade(request, socket, head, (ws) => {
      bridgeWss.emit('connection', ws, request);
    });
  } else {
    socket.destroy();
  }
});

if (isProd) {
  const distDir = path.resolve(__dirname, '../dist');
  app.use(express.static(distDir));
  app.get('*', (_req, res) => {
    res.sendFile(path.join(distDir, 'index.html'));
  });
} else {
  const { createServer: createViteServer } = await import('vite');
  const vite = await createViteServer({
    server: { middlewareMode: true },
    appType: 'spa'
  });
  app.use(vite.middlewares);
}

process.on('unhandledRejection', (err) => {
  console.error('Unhandled rejection:', err);
});

process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', err);
});

server.listen(PORT, () => {
  console.log(`Stremio Discord Activity server running on http://localhost:${PORT}`);
});
