import { WebSocketServer } from 'ws';
import { getBridgeStremioSession, hasBridge, onBridgeStremioSession } from './bridgeHub.js';

// Room state with currentTime advanced to "now", so late joiners land where everyone else is.
function liveState(room) {
  const s = room.state;
  let t = Number(s.currentTime) || 0;
  if (s.isPlaying && s.playbackUrls) t += (Date.now() - s.updatedAt) / 1000;
  return { ...s, currentTime: t, updatedAt: Date.now() };
}

const rooms = new Map();

onBridgeStremioSession((bridgeKey, session) => {
  for (const [roomId, room] of rooms.entries()) {
    if (room.state.bridgeKey === bridgeKey) {
      setRoomStremioSession(roomId, session);
    }
  }
});

function getRoom(roomId) {
  if (!rooms.has(roomId)) {
    rooms.set(roomId, {
      clients: new Set(),
      state: {
        media: null,
        stream: null,
        playbackUrls: null,
        bridgeKey: null,
        queued: null,
        subtitleUrl: null,
        useHls: true,
        isPlaying: false,
        currentTime: 0,
        updatedAt: Date.now()
      },
      stremio: {
        profile: null,
        addons: null,
        library: [],
        continueWatching: []
      }
    });
  }
  return rooms.get(roomId);
}

function broadcast(room, payload, excludeWs = null) {
  const msg = JSON.stringify(payload);
  for (const client of room.clients) {
    if (client !== excludeWs && client.readyState === 1) {
      client.send(msg);
    }
  }
}

export function queueMediaForRoom(roomId, media) {
  const room = getRoom(roomId);
  room.state.queued = { ...media, queuedAt: Date.now() };
  broadcast(room, { type: 'queued', media: room.state.queued });
}

export function setRoomStremioSession(roomId, session) {
  const room = getRoom(roomId);
  if (!session) {
    room.stremio = { profile: null, addons: null, library: [], continueWatching: [] };
  } else {
    room.stremio = {
      profile: session.profile || null,
      addons: session.addons || null,
      library: session.library || [],
      continueWatching: session.continueWatching || []
    };
  }
  broadcast(room, {
    type: 'room_stremio',
    profile: room.stremio.profile,
    addonCount: room.stremio.addons ? room.stremio.addons.length : 0,
    libraryCount: room.stremio.library.length
  });
  return getRoomStremioPublicState(roomId);
}

export function getRoomStremioAddons(roomId) {
  if (!roomId || !rooms.has(roomId)) return null;
  return rooms.get(roomId).stremio?.addons || null;
}

export function getRoomStremioPublicState(roomId) {
  if (!roomId || !rooms.has(roomId)) {
    return { profile: null, library: [], continueWatching: [], hasClonedAddons: false };
  }
  const s = rooms.get(roomId).stremio;
  return {
    profile: s.profile,
    library: s.library,
    continueWatching: s.continueWatching,
    hasClonedAddons: Boolean(s.addons)
  };
}

export function attachSyncServer() {
  const wss = new WebSocketServer({ noServer: true });

  wss.on('connection', (ws) => {
    let currentRoomId = null;
    let user = { id: 'anon', username: 'Guest' };

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }

      if (msg.type === 'join') {
        currentRoomId = msg.roomId || 'default-room';
        user = msg.user || user;
        const room = getRoom(currentRoomId);
        room.clients.add(ws);

        ws.send(
          JSON.stringify({
            type: 'state',
            state: liveState(room),
            participants: room.clients.size
          })
        );
        broadcast(
          room,
          { type: 'participants', participants: room.clients.size, user },
          ws
        );
        return;
      }

      if (!currentRoomId) return;
      const room = getRoom(currentRoomId);

      if (msg.type === 'attach_bridge') {
        const newKey = msg.bridgeKey ? String(msg.bridgeKey).trim() : null;
        const curKey = room.state.bridgeKey;
        // A viewer with an old saved key must not knock out the host's live bridge.
        if (newKey && curKey && newKey !== curKey && hasBridge(curKey) && !hasBridge(newKey)) {
          ws.send(JSON.stringify({ type: 'bridge_attached', bridgeKey: curKey }));
          return;
        }
        room.state.bridgeKey = newKey;
        broadcast(room, { type: 'bridge_attached', bridgeKey: room.state.bridgeKey });
        const bridgeSession = room.state.bridgeKey ? getBridgeStremioSession(room.state.bridgeKey) : null;
        if (bridgeSession) {
          setRoomStremioSession(currentRoomId, bridgeSession);
        }
      } else if (msg.type === 'subtitle') {
        room.state.subtitleUrl = msg.subtitleUrl || null;
        broadcast(room, { type: 'subtitle', subtitleUrl: room.state.subtitleUrl, by: user.username }, ws);
      } else if (msg.type === 'select_media') {
        room.state = {
          ...room.state,
          media: msg.media || null,
          stream: msg.stream || null,
          playbackUrls: msg.playbackUrls || null,
          useHls: msg.useHls ?? true,
          subtitleUrl: null,
          hostUserId: user.id,
          hostName: user.username,
          isPlaying: true,
          currentTime: 0,
          updatedAt: Date.now()
        };
        broadcast(room, { type: 'state', state: room.state, by: user.username });
      } else if (msg.type === 'playback') {
        room.state.isPlaying = Boolean(msg.isPlaying);
        room.state.currentTime = Number(msg.currentTime) || 0;
        room.state.updatedAt = Date.now();
        broadcast(
          room,
          {
            type: 'playback',
            isPlaying: room.state.isPlaying,
            currentTime: room.state.currentTime,
            updatedAt: room.state.updatedAt,
            heartbeat: Boolean(msg.heartbeat),
            by: user.username
          },
          ws
        );
      }
    });

    ws.on('close', () => {
      if (!currentRoomId) return;
      const room = rooms.get(currentRoomId);
      if (!room) return;
      room.clients.delete(ws);
      broadcast(room, { type: 'participants', participants: room.clients.size });
      if (room.clients.size === 0) {
        rooms.delete(currentRoomId);
      }
    });
  });

  return wss;
}
