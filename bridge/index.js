import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = Object.fromEntries(
  process.argv.slice(2).map((arg) => {
    const eq = arg.indexOf('=');
    if (eq === -1) return [arg.replace(/^--/, ''), 'true'];
    return [arg.slice(0, eq).replace(/^--/, ''), arg.slice(eq + 1)];
  })
);

const ROOM_KEY = args.room || process.env.ROOM_KEY;
const SERVER_URL = (args.server || process.env.ACTIVITY_SERVER_URL || 'http://localhost:3000').replace(/\/+$/, '');
const STREMIO_URL = (args.stremio || process.env.STREMIO_SERVER_URL || 'http://127.0.0.1:11470').replace(/\/+$/, '');

if (!ROOM_KEY) {
  console.error('Usage: node bridge.mjs --room=<ROOM_KEY> [--server=https://your-activity-url] [--stremio=http://127.0.0.1:11470]');
  process.exit(1);
}

let WebSocketImpl = globalThis.WebSocket;
if (!WebSocketImpl) {
  const mod = await import('ws');
  WebSocketImpl = mod.default;
}

const wsUrl = SERVER_URL.replace(/^http/, 'ws') + '/bridge-ws';

async function getStremioVersion() {
  try {
    const res = await fetch(`${STREMIO_URL}/settings`, { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return 'offline';
    const data = await res.json();
    return data?.values?.serverVersion || 'unknown';
  } catch {
    return 'offline';
  }
}

function findLocalStremioAuthKey() {
  const home = os.homedir();
  const candidates = [
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Stremio', 'stremio-shell-ng.exe.WebView2', 'EBWebView', 'Default', 'Local Storage', 'leveldb'),
    process.env.APPDATA && path.join(process.env.APPDATA, 'stremio', 'Local Storage', 'leveldb'),
    path.join(home, 'Library', 'Application Support', 'stremio', 'Local Storage', 'leveldb'),
    path.join(home, '.config', 'stremio', 'Local Storage', 'leveldb')
  ].filter(Boolean);

  for (const dir of candidates) {
    try {
      if (!fs.existsSync(dir)) continue;
      const files = fs
        .readdirSync(dir)
        .filter((f) => f.endsWith('.ldb'))
        .map((f) => ({ name: f, mtime: fs.statSync(path.join(dir, f)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime);

      for (const f of files) {
        try {
          const txt = fs.readFileSync(path.join(dir, f.name)).toString('latin1');
          const matches = [...txt.matchAll(/"auth":\{"key":"([^"]+)"/g)];
          if (matches.length) {
            return matches[matches.length - 1][1];
          }
        } catch {}
      }
    } catch {}
  }
  return null;
}

async function fetchLocalStremioSession() {
  const authKey = findLocalStremioAuthKey();
  if (!authKey) return null;

  const rpc = async (endpoint, body) => {
    const res = await fetch(`https://api.strem.io/api/${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(12000)
    });
    const data = await res.json();
    return data?.result || null;
  };

  try {
    const [user, rawAddons, rawLibrary] = await Promise.all([
      rpc('getUser', { type: 'GetUser', authKey }),
      rpc('addonCollectionGet', { type: 'AddonCollectionGet', authKey, update: true }),
      rpc('datastoreGet', { type: 'DatastoreGet', authKey, collection: 'libraryItem', ids: [], all: true })
    ]);

    const profile = {
      id: user?._id || '',
      name: user?.fullname || user?.email?.split('@')[0] || 'Stremio Host',
      email: user?.email || '',
      avatar: user?.avatar || ''
    };

    const addonArray = Array.isArray(rawAddons) ? rawAddons : (rawAddons?.addons || []);
    const addons = addonArray
      .filter((item) => item?.manifest?.id && item?.transportUrl && item.manifest.id !== 'community.stremio.discord.activity')
      .map((item) => {
        const m = item.manifest;
        return {
          id: m.id,
          name: m.name || m.id,
          version: m.version || '1.0.0',
          description: m.description || '',
          logo: m.logo || '',
          manifestUrl: item.transportUrl,
          resources: (m.resources || []).map((r) => (typeof r === 'string' ? r : r.name)),
          rawResources: m.resources || [],
          types: m.types || [],
          catalogs: m.catalogs || [],
          idPrefixes: m.idPrefixes || null
        };
      });

    const libraryArray = Array.isArray(rawLibrary) ? rawLibrary : (rawLibrary?.items || []);
    const library = libraryArray
      .filter((item) => item && !item.removed && item._id && item.name)
      .sort((a, b) => new Date(b._mtime || 0) - new Date(a._mtime || 0))
      .map((item) => ({
        id: item._id,
        type: item.type || 'movie',
        name: item.name,
        poster: item.poster || '',
        background: item.background || '',
        year: item.year || '',
        state: item.state || {}
      }));

    const continueWatching = library.filter(
      (item) => (item.state?.timeOffset || 0) > 0 && (item.state?.duration || 0) > 0
    );

    return { profile, addons, library, continueWatching };
  } catch (err) {
    console.warn('Could not sync Stremio account session:', err.message);
    return null;
  }
}

function connect() {
  console.log(`Connecting Stremio Bridge (${STREMIO_URL}) -> ${wsUrl} [room: ${ROOM_KEY}]`);
  const ws = new WebSocketImpl(wsUrl);

  const onOpen = async () => {
    const stremioVersion = await getStremioVersion();
    ws.send(JSON.stringify({ type: 'register', roomKey: ROOM_KEY, stremioVersion }));
  };

  const onMessage = async (rawOrEvent) => {
    const text = typeof rawOrEvent?.data === 'string'
      ? rawOrEvent.data
      : Buffer.isBuffer(rawOrEvent)
        ? rawOrEvent.toString()
        : String(rawOrEvent?.data || rawOrEvent);

    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }

    if (msg.type === 'registered') {
      console.log(`Bridge active for room "${msg.roomKey}". Keep this window open while hosting.`);
      const session = await fetchLocalStremioSession();
      if (session && ws.readyState === 1) {
        console.log(`Synced ${session.addons.length} addons & ${session.library.length} library items for "${session.profile.name}".`);
        ws.send(JSON.stringify({ type: 'stremio_session', session }));
      }
      return;
    }

    if (msg.type === 'req') {
      const targetUrl = `${STREMIO_URL}${msg.path}`;
      try {
        const upstream = await fetch(targetUrl, {
          method: msg.method || 'GET',
          headers: msg.headers || {},
          body: msg.body ? Buffer.from(msg.body, 'base64') : undefined
        });

        const headersObj = {};
        for (const [k, v] of upstream.headers.entries()) {
          headersObj[k] = v;
        }

        ws.send(
          JSON.stringify({
            type: 'res_head',
            id: msg.id,
            status: upstream.status,
            headers: headersObj
          })
        );

        if (upstream.body) {
          for await (const chunk of upstream.body) {
            if (ws.readyState !== 1) break;
            ws.send(
              JSON.stringify({
                type: 'res_chunk',
                id: msg.id,
                data: Buffer.from(chunk).toString('base64')
              })
            );
          }
        }
        if (ws.readyState === 1) {
          ws.send(JSON.stringify({ type: 'res_end', id: msg.id }));
        }
      } catch (err) {
        if (ws.readyState === 1) {
          ws.send(JSON.stringify({ type: 'res_error', id: msg.id, error: err.message }));
        }
      }
    }
  };

  const onClose = () => {
    console.log('Bridge disconnected. Reconnecting in 3s...');
    setTimeout(connect, 3000);
  };

  const onError = (err) => {
    console.error('Bridge error:', err?.message || 'connection failed');
  };

  if (typeof ws.addEventListener === 'function') {
    ws.addEventListener('open', onOpen);
    ws.addEventListener('message', onMessage);
    ws.addEventListener('close', onClose);
    ws.addEventListener('error', onError);
  } else {
    ws.on('open', onOpen);
    ws.on('message', onMessage);
    ws.on('close', onClose);
    ws.on('error', onError);
  }
}

connect();
