import Hls from 'hls.js';
import { initDiscordSession } from './discord.js';

let session = null;
let ws = null;
let hlsInstance = null;
let currentPlaybackUrls = null;
let roomBridgeKey = localStorage.getItem('stremio_bridge_key') || '';
let publicOrigin = '';
let allAddons = [];
let roomStremioState = { profile: null, library: [], continueWatching: [], hasClonedAddons: false };
let discoverOffset = 0;
let currentMetaContext = null;
let currentSeriesEpisodes = [];
let currentEpisodeIdx = -1;
let idleTimer = null;
// Last known room playback: { playbackUrls, media, stream, isPlaying, currentTime, receivedAt, hostUserId, subtitleUrl }
let roomMedia = null;

const $ = (id) => document.getElementById(id);

const videoEl = $('video-player');
const playerSection = $('player-section');
const playerUi = $('player-ui');
const serverBadge = $('server-badge');
const roomBadge = $('room-badge');
const roomKeyBtn = $('room-key-btn');
const syncStatus = $('sync-status');
const hlsToggle = $('hls-toggle');
const seekBar = $('seek-bar');

/* ---------------- Watch-party helpers ---------------- */
// Shown when Discord blocks autoplay: one click and the viewer is in sync.
const joinOverlay = document.createElement('button');
joinOverlay.type = 'button';
joinOverlay.className = 'join-overlay hidden';
joinOverlay.innerHTML = '<span class="join-icon">&#9654;</span><span>Click to join the movie</span>';
playerSection.appendChild(joinOverlay);

// Shown when a movie is playing in the room but this viewer's player is closed.
const returnPill = document.createElement('button');
returnPill.type = 'button';
returnPill.className = 'return-pill hidden';
document.body.appendChild(returnPill);

function roomTimeNow() {
  if (!roomMedia) return 0;
  return roomMedia.currentTime + (roomMedia.isPlaying ? (Date.now() - roomMedia.receivedAt) / 1000 : 0);
}

function isRoomHost() {
  return Boolean(roomMedia && session?.user?.id && roomMedia.hostUserId === session.user.id);
}

function playerOpen() {
  return !playerSection.classList.contains('hidden');
}

function updateReturnPill() {
  const show = Boolean(roomMedia?.playbackUrls) && !playerOpen();
  returnPill.classList.toggle('hidden', !show);
  if (show) returnPill.innerHTML = `&#9654; Back to the watch party: <strong>${roomMedia.media?.name || 'movie'}</strong>`;
}

function showJoinOverlay() { joinOverlay.classList.remove('hidden'); }
function hideJoinOverlay() { joinOverlay.classList.add('hidden'); }

function tryPlay() {
  const p = videoEl.play();
  if (p && typeof p.catch === 'function') {
    p.then(hideJoinOverlay).catch((err) => {
      if (err && err.name === 'NotAllowedError') showJoinOverlay();
    });
  }
}

joinOverlay.addEventListener('click', (e) => {
  e.stopPropagation();
  hideJoinOverlay();
  if (roomMedia) {
    const t = roomTimeNow();
    if (Math.abs(videoEl.currentTime - t) > 1.5) videoEl.currentTime = t;
    if (roomMedia.isPlaying) tryPlay();
  } else {
    tryPlay();
  }
});

returnPill.addEventListener('click', () => {
  if (!roomMedia?.playbackUrls) return;
  loadVideoState({ ...roomMedia, currentTime: roomTimeNow() });
});

function proxyImg(url) {
  if (!url) return '';
  if (url.startsWith('/')) return url;
  return `/proxy/image?url=${encodeURIComponent(url)}`;
}

function getSyncRoomId() {
  return session?.roomId || 'local-room';
}

function getBridgeOrRoomKey() {
  return roomBridgeKey || getSyncRoomId();
}

function formatTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`;
}

/* ---------------- Navigation ---------------- */
function showView(name) {
  document.querySelectorAll('.view-section').forEach((s) => s.classList.add('hidden'));
  $(`view-${name}`).classList.remove('hidden');
  document.querySelectorAll('.nav-item').forEach((b) => {
    b.classList.toggle('active', b.dataset.view === name);
  });
}

document.querySelectorAll('.nav-item').forEach((btn) => {
  btn.addEventListener('click', () => {
    const view = btn.dataset.view;
    showView(view);
    if (view === 'discover' && !$('discover-grid').children.length) {
      loadDiscoverCatalog();
    } else if (view === 'library') {
      renderLibrary('all');
    } else if (view === 'addons') {
      refreshAddonsList();
    }
  });
});

/* ---------------- Server & Room Sync ---------------- */
async function checkServerStatus() {
  try {
    const res = await fetch(`/api/stremio/status?room=${encodeURIComponent(getBridgeOrRoomKey())}`);
    const data = await res.json();
    if (data.online) {
      serverBadge.textContent = `Stremio: v${data.serverVersion}`;
      serverBadge.className = 'badge badge-ok';
    } else {
      serverBadge.textContent = 'Stremio: Offline';
      serverBadge.className = 'badge badge-warn';
    }
  } catch {
    serverBadge.textContent = 'Stremio: Offline';
    serverBadge.className = 'badge badge-warn';
  }
}

async function fetchRoomStremioState() {
  try {
    const res = await fetch(`/api/room/stremio-state?room=${encodeURIComponent(getSyncRoomId())}`);
    roomStremioState = await res.json();
    updateHostProfileUI();
  } catch {}
}

function updateHostProfileUI() {
  const p = roomStremioState.profile;
  const avatarEl = $('host-avatar');
  const shortEl = $('host-name-short');
  const statusEl = $('stremio-account-status');
  const logoutBtn = $('stremio-logout-btn');

  if (p) {
    shortEl.textContent = p.name.slice(0, 10);
    avatarEl.innerHTML = p.avatar
      ? `<img src="${proxyImg(p.avatar)}" alt="${p.name}" />`
      : p.name.charAt(0).toUpperCase();
    statusEl.textContent = `Cloned: ${p.name} (${allAddons.length || ''} addons, ${roomStremioState.library.length} library items)`;
    logoutBtn.classList.remove('hidden');
  } else {
    shortEl.textContent = 'Host';
    avatarEl.textContent = 'S';
    statusEl.textContent = 'Not signed in (using default Cinemeta).';
    logoutBtn.classList.add('hidden');
  }
}

function connectSync(roomId, user) {
  if (ws) {
    try { ws.close(); } catch {}
  }
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}/ws`);

  ws.addEventListener('open', () => {
    ws.send(JSON.stringify({ type: 'join', roomId, user }));
    if (roomBridgeKey) {
      ws.send(JSON.stringify({ type: 'attach_bridge', bridgeKey: roomBridgeKey }));
    }
  });

  ws.addEventListener('message', async (event) => {
    const msg = JSON.parse(event.data);
    if (msg.participants !== undefined) {
      roomBadge.textContent = `Peers: ${msg.participants}`;
    }

    if (msg.type === 'state') {
      if (msg.state?.bridgeKey && !roomBridgeKey) {
        roomBridgeKey = msg.state.bridgeKey;
        roomKeyBtn.textContent = `Bridge: ${roomBridgeKey.slice(0, 10)}`;
        checkServerStatus();
      }
      if (msg.state?.playbackUrls) {
        const sameMedia =
          playerOpen() &&
          currentPlaybackUrls &&
          currentPlaybackUrls.hlsProxyUrl === msg.state.playbackUrls.hlsProxyUrl;
        roomMedia = { ...msg.state, receivedAt: Date.now() };
        if (sameMedia) {
          applyRemotePlayback({ isPlaying: msg.state.isPlaying, currentTime: msg.state.currentTime, by: msg.by || 'room' });
        } else {
          loadVideoState(roomMedia);
        }
        if (msg.by) syncStatus.textContent = `Loaded by ${msg.by}`;
        updateReturnPill();
      } else if (msg.state?.queued) {
        openDetailView(msg.state.queued);
      }
    } else if (msg.type === 'bridge_attached') {
      roomBridgeKey = msg.bridgeKey || '';
      roomKeyBtn.textContent = roomBridgeKey ? `Bridge: ${roomBridgeKey.slice(0, 10)}` : 'Link Stremio & Bridge';
      checkServerStatus();
    } else if (msg.type === 'room_stremio') {
      await fetchRoomStremioState();
      await loadAddonsAndBoard();
    } else if (msg.type === 'queued' && msg.media) {
      openDetailView(msg.media);
    } else if (msg.type === 'subtitle') {
      applySubtitleTrack(msg.subtitleUrl);
    } else if (msg.type === 'playback') {
      if (roomMedia) {
        roomMedia.isPlaying = Boolean(msg.isPlaying);
        roomMedia.currentTime = Number(msg.currentTime) || 0;
        roomMedia.receivedAt = Date.now();
      }
      applyRemotePlayback(msg);
    }
  });

  ws.addEventListener('close', () => {
    setTimeout(() => {
      if (getSyncRoomId() === roomId) connectSync(roomId, user);
    }, 2500);
  });
}

/* ---------------- Cards, Board, Discover, Library ---------------- */
function createPosterCard(item) {
  const card = document.createElement('div');
  card.className = 'poster-card';
  const prog = item.state?.duration
    ? Math.min(100, Math.round(((item.state.timeOffset || 0) / item.state.duration) * 100))
    : 0;
  card.innerHTML = `
    <img src="${proxyImg(item.poster)}" alt="${item.name}" loading="lazy" />
    ${prog > 0 ? `<div class="progress-bar-mini"><div style="width:${prog}%"></div></div>` : ''}
    <div class="poster-info">
      <div class="poster-title">${item.name}</div>
      <div class="poster-meta">${item.releaseInfo || item.year || item.type}</div>
    </div>
  `;
  card.addEventListener('click', () => openDetailView(item));
  return card;
}

async function loadAddonsAndBoard() {
  const room = encodeURIComponent(getSyncRoomId());
  const res = await fetch(`/api/addons?room=${room}`);
  const data = await res.json();
  allAddons = data.addons || [];
  populateDiscoverCatalogs();
  await renderBoard();
  if (!$('view-addons').classList.contains('hidden')) {
    refreshAddonsList();
  }
}

async function renderBoard() {
  const board = $('board-content');
  board.innerHTML = '<p class="muted">Loading Stremio Board...</p>';
  const rows = [];

  if (roomStremioState.continueWatching?.length) {
    rows.push({
      title: 'Continue Watching',
      metas: roomStremioState.continueWatching.slice(0, 15)
    });
  }

  const catalogTargets = [];
  for (const addon of allAddons) {
    if (!addon.resources.includes('catalog')) continue;
    for (const cat of addon.catalogs || []) {
      if ((cat.extra || []).some((e) => e.isRequired)) continue;
      catalogTargets.push({ addon, cat });
      if (catalogTargets.length >= 4) break;
    }
    if (catalogTargets.length >= 4) break;
  }

  const fetched = await Promise.allSettled(
    catalogTargets.map(async ({ addon, cat }) => {
      const params = new URLSearchParams({
        room: getSyncRoomId(),
        addonId: addon.id,
        type: cat.type,
        id: cat.id
      });
      const res = await fetch(`/api/catalog?${params.toString()}`);
      const d = await res.json();
      const typeLabel = cat.type === 'series' ? 'Series' : 'Movies';
      return {
        title: `${cat.name || cat.id} — ${typeLabel}`,
        metas: (d.metas || []).slice(0, 16)
      };
    })
  );

  for (const r of fetched) {
    if (r.status === 'fulfilled' && r.value.metas.length) {
      rows.push(r.value);
    }
  }

  board.innerHTML = '';
  for (const row of rows) {
    const rowEl = document.createElement('div');
    rowEl.className = 'board-row';
    rowEl.innerHTML = `<h3 class="board-row-title">${row.title}</h3><div class="board-scroll"></div>`;
    const scroll = rowEl.querySelector('.board-scroll');
    for (const item of row.metas) {
      scroll.appendChild(createPosterCard(item));
    }
    board.appendChild(rowEl);
  }
}

function populateDiscoverCatalogs() {
  const type = $('discover-type').value;
  const select = $('discover-catalog');
  select.innerHTML = '';

  for (const addon of allAddons) {
    if (!addon.resources.includes('catalog')) continue;
    for (const cat of addon.catalogs || []) {
      if (cat.type !== type) continue;
      if ((cat.extra || []).some((e) => e.isRequired)) continue;
      const opt = document.createElement('option');
      opt.value = `${addon.id}::${cat.id}`;
      opt.textContent = `${cat.name || cat.id} (${addon.name})`;
      select.appendChild(opt);
    }
  }
}

async function loadDiscoverCatalog(append = false) {
  const grid = $('discover-grid');
  const type = $('discover-type').value;
  const val = $('discover-catalog').value;
  if (!val) {
    grid.innerHTML = '<p class="muted">No catalogs available for this type.</p>';
    return;
  }
  const [addonId, id] = val.split('::');
  if (!append) {
    discoverOffset = 0;
    grid.innerHTML = '<p class="muted">Loading...</p>';
  }

  const params = new URLSearchParams({ room: getSyncRoomId(), addonId, type, id });
  if (append && discoverOffset > 0) params.set('extra', `skip=${discoverOffset}`);

  const res = await fetch(`/api/catalog?${params.toString()}`);
  const data = await res.json();
  const metas = data.metas || [];

  if (!append) grid.innerHTML = '';
  for (const item of metas) {
    grid.appendChild(createPosterCard(item));
  }
  discoverOffset += metas.length;
  $('load-more-wrap').classList.toggle('hidden', metas.length < 20);
}

$('discover-type').addEventListener('change', () => {
  populateDiscoverCatalogs();
  loadDiscoverCatalog(false);
});
$('discover-catalog').addEventListener('change', () => loadDiscoverCatalog(false));
$('load-more-btn').addEventListener('click', () => loadDiscoverCatalog(true));

function renderLibrary(filterType = 'all') {
  const grid = $('library-grid');
  const items = (roomStremioState.library || []).filter(
    (x) => filterType === 'all' || x.type === filterType
  );
  grid.innerHTML = '';
  if (!items.length) {
    grid.innerHTML = '<p class="muted">Sign in with your Stremio account (click <strong>Link Stremio &amp; Bridge</strong>) to clone your Library here.</p>';
    return;
  }
  for (const item of items) {
    grid.appendChild(createPosterCard(item));
  }
}

document.querySelectorAll('#library-tabs .tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('#library-tabs .tab').forEach((t) => t.classList.remove('active'));
    tab.classList.add('active');
    renderLibrary(tab.dataset.libType);
  });
});

/* ---------------- Search ---------------- */
let searchTimer = null;
$('search-input').addEventListener('input', (e) => {
  clearTimeout(searchTimer);
  const q = e.target.value.trim();
  if (!q) {
    showView('board');
    return;
  }
  searchTimer = setTimeout(async () => {
    showView('search');
    $('search-heading').textContent = `Search: "${q}"`;
    const grid = $('search-grid');
    grid.innerHTML = '<p class="muted">Searching all installed addons...</p>';
    const res = await fetch(`/api/search?room=${encodeURIComponent(getSyncRoomId())}&q=${encodeURIComponent(q)}`);
    const data = await res.json();
    grid.innerHTML = '';
    const metas = data.metas || [];
    if (!metas.length) {
      grid.innerHTML = '<p class="muted">No results found.</p>';
      return;
    }
    for (const item of metas) {
      grid.appendChild(createPosterCard(item));
    }
  }, 350);
});

$('clear-search-btn').addEventListener('click', () => {
  $('search-input').value = '';
  showView('board');
});

/* ---------------- Stremio Detail View ---------------- */
$('close-detail-btn').addEventListener('click', () => {
  $('detail-overlay').classList.add('hidden');
});

async function openDetailView(item) {
  const overlay = $('detail-overlay');
  const body = $('detail-body');
  overlay.classList.remove('hidden');
  body.innerHTML = '<p class="muted">Loading details &amp; streams...</p>';

  try {
    const res = await fetch(
      `/api/meta?room=${encodeURIComponent(getSyncRoomId())}&type=${encodeURIComponent(item.type)}&id=${encodeURIComponent(item.id)}`
    );
    const data = await res.json();
    const meta = data.meta || item;
    currentMetaContext = meta;

    $('detail-backdrop').style.backgroundImage = meta.background
      ? `url("${proxyImg(meta.background)}")`
      : 'none';

    let seasonsHtml = '';
    currentSeriesEpisodes = Array.isArray(meta.videos) ? meta.videos : [];
    let selectedVideoId = meta.id;

    if (meta.type === 'series' && currentSeriesEpisodes.length) {
      const seasons = [...new Set(currentSeriesEpisodes.map((v) => v.season))];
      seasonsHtml = `
        <div class="season-tabs" id="season-tabs">
          ${seasons.map((s, i) => `<button class="tab${i === 0 ? ' active' : ''}" data-season="${s}">Season ${s}</button>`).join('')}
        </div>
        <div id="episodes-list" class="episodes-list"></div>
      `;
      selectedVideoId = currentSeriesEpisodes[0].id;
      currentEpisodeIdx = 0;
    } else {
      currentEpisodeIdx = -1;
    }

    body.innerHTML = `
      <div>
        <div class="detail-hero">
          <img src="${proxyImg(meta.poster || item.poster)}" alt="${meta.name}" />
          <div>
            <h1 style="margin:0 0 6px">${meta.name}</h1>
            <div class="muted" style="margin-bottom:10px">${meta.releaseInfo || ''} ${meta.runtime ? '• ' + meta.runtime : ''} ${meta.imdbRating ? '• ★ ' + meta.imdbRating : ''}</div>
            <div class="muted" style="margin-bottom:10px">${(meta.genres || []).join(' • ')}</div>
            <p style="margin:0; font-size:0.92rem; line-height:1.5">${meta.description || ''}</p>
          </div>
        </div>
        ${seasonsHtml}
      </div>
      <div class="streams-panel">
        <h3 style="margin:0 0 8px">Streams</h3>
        <div id="streams-container" class="streams-list"><p class="muted">Fetching streams...</p></div>
      </div>
    `;

    if (meta.type === 'series' && currentSeriesEpisodes.length) {
      const renderSeason = (seasonNum) => {
        const eps = currentSeriesEpisodes.filter((v) => v.season === seasonNum);
        const listEl = $('episodes-list');
        listEl.innerHTML = '';
        eps.forEach((ep) => {
          const row = document.createElement('div');
          row.className = `episode-row${ep.id === selectedVideoId ? ' active' : ''}`;
          row.innerHTML = `<strong>E${ep.episode}</strong> — ${ep.title || ep.name || ''}`;
          row.addEventListener('click', () => {
            selectedVideoId = ep.id;
            currentEpisodeIdx = currentSeriesEpisodes.findIndex((x) => x.id === ep.id);
            listEl.querySelectorAll('.episode-row').forEach((r) => r.classList.remove('active'));
            row.classList.add('active');
            loadStreams(meta, meta.type, ep.id);
          });
          listEl.appendChild(row);
        });
      };

      const firstSeason = currentSeriesEpisodes[0].season;
      renderSeason(firstSeason);
      document.querySelectorAll('#season-tabs .tab').forEach((t) => {
        t.addEventListener('click', () => {
          document.querySelectorAll('#season-tabs .tab').forEach((x) => x.classList.remove('active'));
          t.classList.add('active');
          renderSeason(Number(t.dataset.season));
        });
      });
    }

    await loadStreams(meta, meta.type, selectedVideoId);
  } catch (err) {
    body.innerHTML = `<p class="error-text">${err.message}</p>`;
  }
}

async function loadStreams(meta, type, videoId) {
  const container = $('streams-container');
  container.innerHTML = '<p class="muted">Querying addons...</p>';
  const res = await fetch(
    `/api/streams?room=${encodeURIComponent(getSyncRoomId())}&type=${encodeURIComponent(type)}&id=${encodeURIComponent(videoId)}`
  );
  const data = await res.json();
  // Only streams the player can actually open (torrent or direct link); skip "open in app/browser" entries.
  const streams = (data.streams || []).filter((s) => s.infoHash || s.url);

  if (!streams.length) {
    container.innerHTML = '<p class="muted">No playable streams found. The host needs to run WatchParty-Host.bat and link the bridge.</p>';
    return;
  }

  container.innerHTML = '';
  for (const stream of streams) {
    const el = document.createElement('div');
    el.className = 'stream-item';
    el.innerHTML = `
      <div>
        <div style="font-weight:700; font-size:0.8rem; color:#b8a9ff">${stream._addonName || 'Addon'} • ${stream.name || ''}</div>
        <div class="stream-title">${stream.title || stream.description || stream.infoHash || stream.url || ''}</div>
      </div>
      <button class="btn btn-primary">Play</button>
    `;
    el.addEventListener('click', () => startStream(meta, stream, videoId));
    container.appendChild(el);
  }
}

async function startStream(meta, stream, videoId) {
  $('detail-overlay').classList.add('hidden');
  syncStatus.textContent = 'Preparing stream...';
  playerSection.classList.remove('hidden');

  const res = await fetch('/api/play/prepare', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      infoHash: stream.infoHash,
      fileIdx: stream.fileIdx ?? 0,
      sources: stream.sources || [],
      url: stream.url,
      roomKey: getBridgeOrRoomKey()
    })
  });

  const playbackUrls = await res.json();
  if (!res.ok) {
    syncStatus.textContent = `Error: ${playbackUrls.error}`;
    return;
  }

  const statePayload = {
    media: { id: videoId || meta.id, name: meta.name, type: meta.type },
    stream: { title: stream.title || stream.name || '' },
    playbackUrls,
    currentTime: 0,
    isPlaying: true
  };

  roomMedia = { ...statePayload, hostUserId: session?.user?.id, receivedAt: Date.now() };
  loadVideoState(statePayload);
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify({ type: 'select_media', ...statePayload }));
  }
}

/* ---------------- Custom Stremio Player & Subtitles ---------------- */
function resetIdleTimer() {
  playerUi.classList.remove('idle');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (!videoEl.paused) playerUi.classList.add('idle');
  }, 3000);
}
playerSection.addEventListener('mousemove', resetIdleTimer);
playerSection.addEventListener('click', resetIdleTimer);

// Only explicit user actions (buttons, seek bar, keyboard) are sent to the room.
// Video element events are NOT sent: a viewer's player loading, buffering or being
// closed must never pause or rewind everyone else.
function sendPlaybackSync(heartbeat = false) {
  if (!ws || ws.readyState !== 1 || !currentPlaybackUrls) return;
  const isPlaying = !videoEl.paused;
  const currentTime = videoEl.currentTime;
  ws.send(JSON.stringify({ type: 'playback', isPlaying, currentTime, heartbeat }));
  if (roomMedia && !heartbeat) {
    roomMedia.isPlaying = isPlaying;
    roomMedia.currentTime = currentTime;
    roomMedia.receivedAt = Date.now();
  }
}

function userTogglePlay() {
  hideJoinOverlay();
  if (videoEl.paused) tryPlay();
  else videoEl.pause();
  sendPlaybackSync();
}

function userSeek(t) {
  videoEl.currentTime = Math.max(0, t);
  sendPlaybackSync();
}

// Whoever started the movie reports its position every 5s so everyone stays together.
setInterval(() => {
  if (isRoomHost() && playerOpen() && !videoEl.paused && videoEl.readyState >= 2) {
    sendPlaybackSync(true);
  }
}, 5000);

videoEl.addEventListener('play', () => {
  $('play-pause-btn').innerHTML = '&#10074;&#10074;';
});
videoEl.addEventListener('pause', () => {
  $('play-pause-btn').innerHTML = '&#9654;';
  playerUi.classList.remove('idle');
});

videoEl.addEventListener('timeupdate', () => {
  if (!videoEl.duration) return;
  seekBar.value = (videoEl.currentTime / videoEl.duration) * 100;
  $('time-current').textContent = formatTime(videoEl.currentTime);
  $('time-duration').textContent = formatTime(videoEl.duration);
});

seekBar.addEventListener('input', () => {
  if (!videoEl.duration) return;
  videoEl.currentTime = (Number(seekBar.value) / 100) * videoEl.duration;
});
seekBar.addEventListener('change', () => sendPlaybackSync());

$('play-pause-btn').addEventListener('click', userTogglePlay);
$('skip-back-btn').addEventListener('click', () => userSeek(videoEl.currentTime - 10));
$('skip-fwd-btn').addEventListener('click', () => userSeek(videoEl.currentTime + 10));
$('volume-bar').addEventListener('input', (e) => { videoEl.volume = Number(e.target.value); });
$('mute-btn').addEventListener('click', () => { videoEl.muted = !videoEl.muted; });
$('speed-select').addEventListener('change', (e) => { videoEl.playbackRate = Number(e.target.value); });

$('next-ep-btn').addEventListener('click', () => {
  if (currentMetaContext && currentEpisodeIdx >= 0 && currentEpisodeIdx + 1 < currentSeriesEpisodes.length) {
    const nextEp = currentSeriesEpisodes[currentEpisodeIdx + 1];
    currentEpisodeIdx += 1;
    openDetailView(currentMetaContext);
    loadStreams(currentMetaContext, 'series', nextEp.id);
  }
});

function applyRemotePlayback(msg) {
  if (!playerOpen() || !currentPlaybackUrls) return; // player closed: roomMedia keeps track for "Back to the watch party"
  const target = Number(msg.currentTime) || 0;
  // Heartbeats only correct real drift; explicit seeks/pauses apply tighter.
  const threshold = msg.heartbeat ? 3 : 1.5;
  if (Math.abs(videoEl.currentTime - target) > threshold) {
    videoEl.currentTime = target;
  }
  if (msg.isPlaying && videoEl.paused) {
    if (joinOverlay.classList.contains('hidden')) tryPlay();
  } else if (!msg.isPlaying && !videoEl.paused) {
    videoEl.pause();
  }
  if (!msg.heartbeat) syncStatus.textContent = `${msg.isPlaying ? 'Playing' : 'Paused'} • ${msg.by}`;
}

function attachMediaSource(url, isHls, { startTime = 0, autoplay = true } = {}) {
  if (hlsInstance) {
    hlsInstance.destroy();
    hlsInstance = null;
  }
  videoEl.removeAttribute('src');
  if (isHls && Hls.isSupported()) {
    hlsInstance = new Hls({ maxBufferLength: 30, startPosition: startTime > 1 ? startTime : -1 });
    hlsInstance.loadSource(url);
    hlsInstance.attachMedia(videoEl);
    hlsInstance.on(Hls.Events.MANIFEST_PARSED, () => {
      // Catch up on the seconds spent loading.
      if (roomMedia && !isRoomHost() && roomMedia.isPlaying) {
        const t = roomTimeNow();
        if (Math.abs(videoEl.currentTime - t) > 3) videoEl.currentTime = t;
      }
      if (autoplay) tryPlay();
    });
  } else {
    videoEl.src = url;
    videoEl.addEventListener('loadedmetadata', () => {
      if (startTime > 1) videoEl.currentTime = startTime;
    }, { once: true });
    if (autoplay) tryPlay();
  }
}

async function loadSubtitlesForMedia(type, id) {
  const menu = $('subtitles-menu');
  menu.innerHTML = '<button class="sub-option active" data-url="">Off</button>';
  try {
    const res = await fetch(
      `/api/subtitles?room=${encodeURIComponent(getSyncRoomId())}&type=${encodeURIComponent(type)}&id=${encodeURIComponent(id)}`
    );
    const data = await res.json();
    for (const sub of (data.subtitles || []).slice(0, 25)) {
      const btn = document.createElement('button');
      btn.className = 'sub-option';
      btn.dataset.url = sub.url;
      btn.textContent = `${sub.lang || 'sub'} (${sub._addonName || 'Addon'})`;
      btn.addEventListener('click', () => {
        applySubtitleTrack(sub.url);
        menu.classList.add('hidden');
        if (ws && ws.readyState === 1) {
          ws.send(JSON.stringify({ type: 'subtitle', subtitleUrl: sub.url }));
        }
      });
      menu.appendChild(btn);
    }
    menu.querySelector('[data-url=""]').addEventListener('click', () => {
      applySubtitleTrack('');
      menu.classList.add('hidden');
      if (ws && ws.readyState === 1) {
        ws.send(JSON.stringify({ type: 'subtitle', subtitleUrl: '' }));
      }
    });
  } catch {}
}

function applySubtitleTrack(url) {
  videoEl.querySelectorAll('track').forEach((t) => t.remove());
  if (!url) return;
  const track = document.createElement('track');
  track.kind = 'subtitles';
  track.label = 'Subtitles';
  track.default = true;
  track.src = `/proxy/subtitle?url=${encodeURIComponent(url)}`;
  videoEl.appendChild(track);
  if (videoEl.textTracks[0]) {
    videoEl.textTracks[0].mode = 'showing';
  }
}

$('subtitles-btn').addEventListener('click', () => {
  $('subtitles-menu').classList.toggle('hidden');
});

function loadVideoState(state) {
  currentPlaybackUrls = state.playbackUrls;
  const useHls = hlsToggle.checked;
  const targetUrl = useHls ? currentPlaybackUrls.hlsProxyUrl : currentPlaybackUrls.directProxyUrl;

  $('now-playing-title').textContent = state.media?.name || 'Playing Stream';
  $('now-playing-sub').textContent = state.stream?.title?.split('\n')[0] || '';
  $('next-ep-btn').classList.toggle('hidden', state.media?.type !== 'series' || currentEpisodeIdx < 0);
  playerSection.classList.remove('hidden');
  hideJoinOverlay();
  updateReturnPill();

  attachMediaSource(targetUrl, useHls, {
    startTime: Number(state.currentTime) || 0,
    autoplay: state.isPlaying !== false
  });
  if (state.media?.id) loadSubtitlesForMedia(state.media.type, state.media.id);
  if (state.subtitleUrl) applySubtitleTrack(state.subtitleUrl);
}

hlsToggle.addEventListener('change', () => {
  if (!currentPlaybackUrls) return;
  const useHls = hlsToggle.checked;
  attachMediaSource(useHls ? currentPlaybackUrls.hlsProxyUrl : currentPlaybackUrls.directProxyUrl, useHls, {
    startTime: videoEl.currentTime,
    autoplay: !videoEl.paused
  });
});

// Closing the player only affects this viewer; the movie keeps going for everyone else.
$('close-player-btn').addEventListener('click', () => {
  videoEl.pause();
  if (hlsInstance) {
    hlsInstance.destroy();
    hlsInstance = null;
  }
  videoEl.removeAttribute('src');
  currentPlaybackUrls = null;
  hideJoinOverlay();
  if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
  playerSection.classList.add('hidden');
  updateReturnPill();
});

function toggleFullscreen() {
  if (document.fullscreenEnabled) {
    if (!document.fullscreenElement) playerSection.requestFullscreen?.().catch(() => {});
    else document.exitFullscreen?.().catch(() => {});
  }
}
$('fullscreen-btn').addEventListener('click', toggleFullscreen);

document.addEventListener('keydown', (e) => {
  if (playerSection.classList.contains('hidden')) return;
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
  if (e.key === 'f' || e.key === 'F') {
    e.preventDefault();
    toggleFullscreen();
  } else if (e.key === ' ') {
    e.preventDefault();
    userTogglePlay();
  }
});

/* ---------------- Addons & Host Setup Modal ---------------- */
async function refreshAddonsList() {
  const list = $('addons-list');
  const res = await fetch(`/api/addons?room=${encodeURIComponent(getSyncRoomId())}`);
  const { addons } = await res.json();
  allAddons = addons || [];
  list.innerHTML = '';

  for (const addon of allAddons) {
    const row = document.createElement('div');
    row.className = 'addon-row';
    row.innerHTML = `
      <div>
        <strong>${addon.name}</strong> <span class="muted">v${addon.version}</span>
        <div class="muted" style="font-size:0.78rem">${addon.resources.join(', ')} • ${addon.manifestUrl}</div>
      </div>
      ${
        roomStremioState.hasClonedAddons
          ? '<span class="muted">Cloned</span>'
          : addon.id === 'com.linvo.cinemeta'
            ? '<span class="muted">Built-in</span>'
            : `<button class="btn btn-danger" data-remove="${addon.id}">Remove</button>`
      }
    `;
    const rmBtn = row.querySelector('[data-remove]');
    if (rmBtn) {
      rmBtn.addEventListener('click', async () => {
        await fetch(`/api/addons/${encodeURIComponent(addon.id)}`, { method: 'DELETE' });
        await loadAddonsAndBoard();
      });
    }
    list.appendChild(row);
  }
}

$('install-addon-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = $('addon-error');
  errEl.classList.add('hidden');
  const manifestUrl = $('addon-url-input').value.trim();

  const res = await fetch('/api/addons', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ manifestUrl })
  });
  const data = await res.json();
  if (!res.ok) {
    errEl.textContent = data.error || 'Failed to install addon';
    errEl.classList.remove('hidden');
    return;
  }
  $('addon-url-input').value = '';
  await loadAddonsAndBoard();
});

function generateRoomKey() {
  return 'room-' + Math.random().toString(36).slice(2, 8);
}

function updateBridgeModalPreview() {
  const key = ($('bridge-key-input').value || '').trim() || 'room-1';
  const cfg = encodeURIComponent(`room=${key}`);
  const origin = publicOrigin || window.location.origin;
  $('modal-manifest-url').textContent = `${origin}/${cfg}/manifest.json`;
  $('modal-bridge-cmd').textContent = `curl -sL ${origin}/download/bridge.mjs -o bridge.mjs && node bridge.mjs --room=${key} --server=${origin}`;
}

async function copyWithFeedback(btn, text, selectEl = null) {
  let copied = false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      copied = true;
    }
  } catch {}

  if (!copied) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      ta.setSelectionRange(0, text.length);
      copied = document.execCommand('copy');
      document.body.removeChild(ta);
    } catch {}
  }

  if (!copied && selectEl) {
    const range = document.createRange();
    range.selectNodeContents(selectEl);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }

  const prev = btn.textContent;
  btn.textContent = copied ? 'Copied!' : 'Press Ctrl+C';
  setTimeout(() => { btn.textContent = prev; }, 1400);
}

function openHostModal() {
  $('bridge-key-input').value = roomBridgeKey || generateRoomKey();
  updateBridgeModalPreview();
  $('bridge-modal').classList.remove('hidden');
}

roomKeyBtn.addEventListener('click', openHostModal);
$('host-profile-btn').addEventListener('click', openHostModal);
$('bridge-key-input').addEventListener('input', updateBridgeModalPreview);
$('gen-bridge-key-btn').addEventListener('click', () => {
  $('bridge-key-input').value = generateRoomKey();
  updateBridgeModalPreview();
});
$('copy-bridge-key-btn').addEventListener('click', () => copyWithFeedback($('copy-bridge-key-btn'), $('bridge-key-input').value.trim(), $('bridge-key-input')));
$('copy-manifest-url-btn').addEventListener('click', () => copyWithFeedback($('copy-manifest-url-btn'), $('modal-manifest-url').textContent, $('modal-manifest-url')));
$('copy-bridge-cmd-btn').addEventListener('click', () => copyWithFeedback($('copy-bridge-cmd-btn'), $('modal-bridge-cmd').textContent, $('modal-bridge-cmd')));

$('unlink-bridge-btn').addEventListener('click', async () => {
  roomBridgeKey = '';
  localStorage.removeItem('stremio_bridge_key');
  roomKeyBtn.textContent = 'Link Stremio & Bridge';
  if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'attach_bridge', bridgeKey: '' }));
  $('bridge-modal').classList.add('hidden');
  await checkServerStatus();
});

$('bridge-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  roomBridgeKey = $('bridge-key-input').value.trim();
  if (roomBridgeKey) localStorage.setItem('stremio_bridge_key', roomBridgeKey);
  else localStorage.removeItem('stremio_bridge_key');
  roomKeyBtn.textContent = roomBridgeKey ? `Bridge: ${roomBridgeKey.slice(0, 10)}` : 'Link Stremio & Bridge';
  if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'attach_bridge', bridgeKey: roomBridgeKey }));
  $('bridge-modal').classList.add('hidden');
  await checkServerStatus();
});

$('stremio-login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = $('stremio-login-err');
  errEl.classList.add('hidden');
  const email = $('stremio-email').value.trim();
  const password = $('stremio-password').value;

  const res = await fetch('/api/room/stremio-login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomId: getSyncRoomId(), email, password })
  });
  const data = await res.json();
  if (!res.ok) {
    errEl.textContent = data.error || 'Stremio login failed';
    errEl.classList.remove('hidden');
    return;
  }
  $('stremio-password').value = '';
  roomStremioState = data;
  await loadAddonsAndBoard();
  updateHostProfileUI();
});

$('stremio-logout-btn').addEventListener('click', async () => {
  const res = await fetch('/api/room/stremio-disconnect', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomId: getSyncRoomId() })
  });
  roomStremioState = await res.json();
  updateHostProfileUI();
  await loadAddonsAndBoard();
});

document.querySelectorAll('[data-close]').forEach((el) => {
  el.addEventListener('click', () => $(el.dataset.close).classList.add('hidden'));
});

/* ---------------- Bootstrap ---------------- */
async function bootstrap() {
  try {
    const cfg = await fetch('/api/config').then((r) => r.json());
    if (cfg?.publicUrl) publicOrigin = cfg.publicUrl.replace(/\/+$/, '');
  } catch {}
  try {
    session = await initDiscordSession();
  } catch (err) {
    console.warn('Discord SDK init fallback:', err);
    session = { inDiscord: false, roomId: 'fallback-room', user: { id: 'guest', username: 'Guest' } };
  }
  roomKeyBtn.textContent = roomBridgeKey ? `Bridge: ${roomBridgeKey.slice(0, 10)}` : 'Link Stremio & Bridge';
  await checkServerStatus();
  await fetchRoomStremioState();
  connectSync(getSyncRoomId(), session.user);
  await loadAddonsAndBoard();
}

bootstrap();
