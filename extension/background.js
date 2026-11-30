// Mikaela VPN — service worker (MV3). Управляет прокси браузера и подставляет логин/пароль прокси-сервера.
// Единственный источник — API веб-сервера бота (актуальные живые прокси, статус обновляется раз в 5 минут).
// Ключ подставляется при сборке (GitHub Actions secret EXT_API_KEY), в репозитории его нет.
const API_URL = 'https://extensions.mikaelavpn.xyz/api/v1/proxies?online=1';
const API_KEY = '__API_KEY__';
const TTL = 5 * 60e3;
const BASE_BYPASS = ['<local>', 'localhost', '127.0.0.1', '[::1]', '*.local', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'];

const get = (k) => chrome.storage.local.get(k);
const set = (o) => chrome.storage.local.set(o);

const okServer = s => s && s.host && s.port && s.username && !/REPLACE/.test(s.host);

// Один запрос в полёте: параллельные вызовы ждут общий результат
let inflight = null;

async function pull(prev) {
  const now = Date.now();
  await set({ lastTry: now });
  const fail = async () => {     // сеть / 5xx: экспоненциальная пауза 5 → 10 → 20 … до 5 минут
    const { fails = 0 } = await get('fails');
    const n = fails + 1;
    await set({ fails: n, nextTry: Date.now() + Math.min(5 * 2 ** (n - 1), 300) * 1000 });
    return prev;
  };
  const c = new AbortController(), to = setTimeout(() => c.abort(), 10000);
  let r;
  try { r = await fetch(API_URL, { method: 'GET', cache: 'no-store', signal: c.signal, headers: { Authorization: 'Bearer ' + API_KEY } }); }
  catch { return fail(); } finally { clearTimeout(to); }
  if (r.status === 401) { await set({ keyBad: true, nextTry: Date.now() + 6 * 3600e3 }); return prev; }   // ключ отозван/неверен: не повторяем, остаётся последний список
  if (r.status === 429) { const ra = parseInt(r.headers.get('Retry-After'), 10); await set({ nextTry: Date.now() + (ra > 0 ? ra : 60) * 1000 }); return prev; }
  if (!r.ok) return fail();
  let j; try { j = await r.json(); } catch { return fail(); }
  const arr = Array.isArray(j) ? j : (j.proxies || j.items || j.data || []);
  const list = arr.filter(x => x && x.online !== false).map(x => ({
    id: String(x.id), name: x.name || String(x.country || x.id), country: String(x.country || ''),
    scheme: x.scheme || 'https', host: x.host, port: x.port, username: x.username, password: x.password
  })).filter(okServer);
  await set({ fails: 0, keyBad: false, nextTry: 0, fetchedAt: Date.now(), ...(list.length ? { servers: list } : {}) });
  return list.length ? list : prev;
}

// Не чаще раза в 5 минут; force — при старте и при повторном 407 (но не чаще раза в 30 секунд)
async function loadServers(force) {
  const st = await get(['servers', 'fetchedAt', 'nextTry', 'lastTry']);
  const have = st.servers || [], now = Date.now();
  if (have.length && !force && now - (st.fetchedAt || 0) < TTL) return have;
  if (now < (st.nextTry || 0)) return have;
  if (force && have.length && now - (st.lastTry || 0) < 30e3) return have;
  if (!inflight) inflight = pull(have).finally(() => { inflight = null; });
  return inflight;
}

async function badge(on) {
  const p = on ? 'on' : 'off';
  await chrome.action.setIcon({ path: { 16: `icons/${p}16.png`, 32: `icons/${p}32.png`, 48: `icons/${p}48.png` } });
  await chrome.action.setBadgeText({ text: on ? 'ON' : '' });
  if (on) await chrome.action.setBadgeBackgroundColor({ color: '#30d158' });
}

async function connect(server) {
  const servers = await loadServers(false);
  const s = typeof server === 'string' ? servers.find(x => x.id === server) : server;
  if (!s) throw new Error('server');
  const bypass = [...BASE_BYPASS, ...servers.map(x => x.host)];   // сами прокси-серверы не пускаем через прокси
  await chrome.proxy.settings.set({ scope: 'regular', value: { mode: 'fixed_servers', rules: { singleProxy: { scheme: s.scheme || 'https', host: s.host, port: +s.port }, bypassList: bypass } } });
  const d = await chrome.proxy.settings.get({ incognito: false });
  if (d.levelOfControl !== 'controlled_by_this_extension') throw new Error('controlled');
  await set({ on: true, active: s.id, lastError: '' });
  await badge(true);
  return s.id;
}

async function disconnect() {
  await chrome.proxy.settings.clear({ scope: 'regular' });
  await set({ on: false, lastError: '' });
  await badge(false);
}

async function state() {
  const d = await chrome.proxy.settings.get({ incognito: false });
  const mine = d.levelOfControl === 'controlled_by_this_extension' && d.value && d.value.mode === 'fixed_servers';
  const st = await get(['active', 'lastError', 'keyBad']);
  if (!mine) { await set({ on: false }); await badge(false); }
  return { on: !!mine, active: st.active || null, other: d.levelOfControl === 'controlled_by_other_extensions', error: st.lastError || '', outdated: !!st.keyBad };
}

// логин и пароль прокси подставляются только для проверки подлинности самого прокси-сервера
const tries = new Map();
chrome.webRequest.onAuthRequired.addListener((details, cb) => {
  if (!details.isProxy) return cb({});
  get(['servers', 'active']).then(({ servers = [], active }) => {
    const s = servers.find(x => x.id === active && x.host === details.challenger.host);
    if (!s) return cb({});
    const n = (tries.get(details.requestId) || 0) + 1; tries.set(details.requestId, n);
    if (tries.size > 200) tries.clear();
    if (n > 2) { loadServers(true); return cb({ cancel: true }); }   // 407 при «правильных» данных: пароль мог смениться — один раз перезапрашиваем список
    cb({ authCredentials: { username: s.username, password: s.password } });
  });
}, { urls: ['<all_urls>'] }, ['asyncBlocking']);

chrome.proxy.onProxyError.addListener((e) => { set({ lastError: String(e.error || 'proxy error').slice(0, 160) }); });

chrome.runtime.onMessage.addListener((m, _s, send) => {
  (async () => {
    try {
      if (m.type === 'state') send({ ok: true, ...(await state()), servers: await loadServers(false) });
      else if (m.type === 'refresh') send({ ok: true, servers: await loadServers(false) });
      else if (m.type === 'connect') { const id = await connect(m.server); send({ ok: true, active: id }); }
      else if (m.type === 'disconnect') { await disconnect(); send({ ok: true }); }
    } catch (e) { send({ ok: false, error: e.message }); }
  })();
  return true;
});

chrome.runtime.onInstalled.addListener(() => { loadServers(true); state(); });
chrome.runtime.onStartup.addListener(() => { state(); });
