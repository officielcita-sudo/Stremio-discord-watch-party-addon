const STREMIO_API = 'https://api.strem.io/api';

async function stremioRpc(endpoint, body) {
  const res = await fetch(`${STREMIO_API}/${endpoint}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000)
  });
  const data = await res.json();
  if (!res.ok || data.error) {
    throw new Error(data?.error?.message || `Stremio API ${endpoint} failed (${res.status})`);
  }
  return data.result;
}

export async function loginStremioAccount({ email, password, authKey }) {
  let key = authKey;
  let user = null;

  if (email && password) {
    const result = await stremioRpc('login', {
      type: 'Login',
      email,
      password,
      facebook: false
    });
    key = result.authKey;
    user = result.user;
  } else if (key) {
    user = await stremioRpc('getUser', {
      type: 'GetUser',
      authKey: key
    });
  } else {
    throw new Error('Provide Stremio email & password or an authKey');
  }

  const profile = {
    id: user?._id || '',
    name: user?.fullname || user?.email?.split('@')[0] || 'Stremio Host',
    email: user?.email || '',
    avatar: user?.avatar || ''
  };

  const [rawAddons, rawLibrary] = await Promise.all([
    stremioRpc('addonCollectionGet', {
      type: 'AddonCollectionGet',
      authKey: key,
      update: true
    }),
    stremioRpc('datastoreGet', {
      type: 'DatastoreGet',
      authKey: key,
      collection: 'libraryItem',
      ids: [],
      all: true
    })
  ]);

  const addonArray = Array.isArray(rawAddons) ? rawAddons : (rawAddons?.addons || []);
  const addons = addonArray
    .filter((item) => item?.manifest?.id && item?.transportUrl)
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
  const allItems = libraryArray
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

  const continueWatching = allItems.filter(
    (item) => (item.state?.timeOffset || 0) > 0 && (item.state?.duration || 0) > 0
  );

  return {
    profile,
    addons,
    library: allItems,
    continueWatching
  };
}
