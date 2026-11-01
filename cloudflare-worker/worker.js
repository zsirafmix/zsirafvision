/**
 * ZsirafVision v4.8.0 – Cloudflare Worker (proxy + hibajelentő + stats)
 *
 * Végpontok:
 *   GET  /api/proxy?url=<stream>&ua=<ua>&ref=<referer>[&exp=&sig=]  – stream proxy, M3U8 átírás
 *   POST /api/report                       – hibajelentés mentése KV-ba (REPORTS)
 *   GET  /api/report[?limit=50]            – jelentések listája (CSAK tokennel: Authorization: Bearer <REPORT_TOKEN>)
 *   GET  /api/stats                        – állapot
 *   POST /api/heartbeat {sid, ch}          – v4.6: néző jelzés (Durable Object, memóriában)
 *   GET  /api/viewers                      – v4.6: {total, perChannel} az utolsó 2 percből
 *   GET  /api/viewstats?days=30            – v4.8: nézettségi statisztika (CSAK PIN-nel: X-Stats-Pin: <STATS_PIN>)
 *   GET  /health                           – életjel
 *
 * Biztonság (v4.5):
 *   - Szigorú host allowlist: public/allowed_hosts.json (channels.json + adult.json + iptv-org Világ lista).
 *     A playlistekből származó szegmens/al-playlist URL-ek HMAC-aláírást kapnak (RENDER_SIGN_KEY),
 *     így CDN-hostok is működnek, de tetszőleges URL nem proxyzható.
 *   - IP-címes / nem 80-443 portos cél -> 302 a Render proxyhoz (server.py), aláírt URL-lel.
 *   - Csak média tartalomtípus (m3u8, ts, m4s, aac, mp4, kulcs) mehet át; méret- és időkorlát.
 *   - IP-nkénti rate limit (proxy: memóriában, jelentés: KV), CORS csak a saját oldalnak, biztonsági fejlécek.
 *
 * Titkok (wrangler secret put): REPORT_TOKEN, RENDER_SIGN_KEY, STATS_PIN (v4.8)
 */
import HOSTS from '../public/allowed_hosts.json';

const VERSION = '4.8.0';
const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
// v4.7: tartalék proxyk listája – env.PROXY_BACKENDS (JSON: [{name,url,priority}]) felülírja
const DEFAULT_BACKENDS = [{ name: 'render', url: 'https://zsirafvision-proxy2.onrender.com', priority: 1 }];
const HEALTH_KEY = 'backend-health';
const HEALTH_CACHE_MS = 60000;
let HEALTH = null, HEALTH_AT = 0, RR = 0;
function backends(env) {
  let list = DEFAULT_BACKENDS;
  try { if (env.PROXY_BACKENDS) list = JSON.parse(env.PROXY_BACKENDS); } catch {}
  return list.filter((b) => /^https:\/\//.test(b.url || '')).sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99));
}
async function loadHealth(env) {
  if (HEALTH && Date.now() - HEALTH_AT < HEALTH_CACHE_MS) return HEALTH;
  HEALTH = (env.REPORTS && await env.REPORTS.get(HEALTH_KEY, 'json').catch(() => null)) || {};
  HEALTH_AT = Date.now();
  return HEALTH;
}
// Az első egészséges prioritási szint backendjei közt körbeforgat (sávszél-elosztás)
async function pickBackend(env) {
  const list = backends(env), h = await loadHealth(env);
  const up = list.filter((b) => h[b.name]?.ok !== false);
  if (!up.length) return list[0];
  const best = up.filter((b) => (b.priority ?? 99) === (up[0].priority ?? 99));
  return best[(RR++) % best.length];
}
async function probe(b) {
  const t0 = Date.now();
  try {
    const r = await fetch(`${b.url}/health`, { signal: AbortSignal.timeout(20000), headers: { 'User-Agent': 'ZsirafVision-health' } });
    const txt = (await r.text()).slice(0, 300);
    const ok = r.ok && /ZsirafVision/i.test(txt) && !/suspend|exceeded|quota|disabled|payment/i.test(txt);
    return { ok, status: r.status, ms: Date.now() - t0, at: new Date().toISOString(), info: ok ? txt.slice(0, 60) : txt.slice(0, 100) };
  } catch (e) {
    return { ok: false, status: 0, ms: Date.now() - t0, at: new Date().toISOString(), info: 'timeout/hiba' };
  }
}
async function healthCheck(env) {
  const list = backends(env), res = {};
  await Promise.all(list.map(async (b) => {
    let r = await probe(b);
    if (!r.ok) { await new Promise((z) => setTimeout(z, 3000)); r = await probe(b); } // hidegindítás: 2. próba
    res[b.name] = r;
  }));
  const old = (env.REPORTS && await env.REPORTS.get(HEALTH_KEY, 'json').catch(() => null)) || {};
  const changed = list.some((b) => old[b.name]?.ok !== res[b.name].ok);
  const stale = !old._at || Date.now() - Date.parse(old._at) > 3600e3;
  res._at = new Date().toISOString();
  if (env.REPORTS && (changed || stale)) await env.REPORTS.put(HEALTH_KEY, JSON.stringify(res)); // max ~1 írás/óra, ha nincs változás
  HEALTH = res; HEALTH_AT = Date.now();
  return res;
}
async function backendStatus(env) {
  const h = await loadHealth(env);
  return { checkedAt: h._at || null, backends: backends(env).map((b) => ({ name: b.name, url: b.url, priority: b.priority ?? 99, ...(h[b.name] || { ok: null, info: 'még nem ellenőrzött' }) })) };
}
const ALLOWED_HOSTS = new Set([...(HOSTS.channels || []), ...(HOSTS.world || [])].map((h) => h.toLowerCase()));
const ALLOWED_ORIGINS = new Set(['https://zsirafmix.github.io']);
const LOCAL_ORIGIN_RE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
const MEDIA_CT_RE = /(mpegurl|video\/mp2t|video\/mp4|video\/iso\.segment|audio\/aac|audio\/mp4|audio\/mpeg|application\/mp4|octet-stream|binary\/octet-stream|video\/x-flv)/i;
const PLAYLIST_RE = /\.m3u8?(\?|$)/i;
const MAX_PLAYLIST = 2 * 1024 * 1024;
const MAX_SEGMENT = 40 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 15000;
const SIGN_TTL_SEC = 6 * 3600;
const PROXY_RATE_PER_MIN = 900;
let STARTED = 0;

const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Strict-Transport-Security': 'max-age=31536000',
};

function corsFor(request) {
  const o = request.headers.get('Origin');
  if (o && (ALLOWED_ORIGINS.has(o) || LOCAL_ORIGIN_RE.test(o))) {
    return {
      'Access-Control-Allow-Origin': o,
      Vary: 'Origin',
      'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Range, Authorization, X-Stats-Pin',
      'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
      'Access-Control-Max-Age': '86400',
    };
  }
  return {};
}
const originOk = (request) => {
  const o = request.headers.get('Origin');
  return !o || ALLOWED_ORIGINS.has(o) || LOCAL_ORIGIN_RE.test(o);
};

let CUR_CORS = {};
const hdr = (extra = {}) => ({ ...SEC_HEADERS, ...CUR_CORS, ...extra });
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: hdr({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }) });

// ---------------------------------------------------------------------------
// HMAC aláírás (ugyanaz a formátum, mint server.py-ban)
// ---------------------------------------------------------------------------
let KEY_CACHE = null;
async function hmacKey(env) {
  if (!env.RENDER_SIGN_KEY) return null;
  if (!KEY_CACHE) {
    KEY_CACHE = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.RENDER_SIGN_KEY), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  }
  return KEY_CACHE;
}
async function sign(env, url, exp, ua, ref) {
  const key = await hmacKey(env);
  if (!key) return '';
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${url}|${exp}|${ua}|${ref}`))).slice(0, 18);
  return btoa(String.fromCharCode(...mac)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
async function sigValid(env, url, exp, ua, ref, sig) {
  if (!sig || !exp || !(+exp > Date.now() / 1000)) return false;
  const want = await sign(env, url, exp, ua, ref);
  return !!want && safeEqual(want, sig);
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------
export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(healthCheck(env)); // v4.7: minden backend ellenőrzése + ébren tartás
  },

  async fetch(request, env, ctx) {
    if (!STARTED) STARTED = Date.now();
    CUR_CORS = corsFor(request);
    if (request.method === 'OPTIONS') return new Response(null, { status: originOk(request) ? 204 : 403, headers: hdr() });
    const url = new URL(request.url);
    try {
      switch (url.pathname) {
        case '/':
          return new Response(`OK – ZsirafVision Proxy v${VERSION}`, { headers: hdr({ 'Content-Type': 'text/plain; charset=utf-8' }) });
        case '/health':
          return json({ ok: true, version: VERSION, ...(await backendStatus(env)) });
        case '/api/proxy':
          return await handleProxy(request, url, env);
        case '/api/report':
          return await handleReport(request, url, env);
        case '/api/heartbeat':
          return await handleHeartbeat(request, env);
        case '/api/viewers':
          return await handleViewers(request, env);
        case '/api/viewstats':
          return await handleViewStats(request, url, env);
        case '/api/stats':
          return json({
            status: 'ONLINE', version: VERSION, platform: 'cloudflare-workers',
            region: request.cf?.colo || 'n/a', country: request.cf?.country || 'n/a',
            uptimeSec: Math.round((Date.now() - STARTED) / 1000),
            reportsStorage: env.REPORTS ? 'kv' : 'nincs beállítva',
            proxyBackends: await backendStatus(env),
          });
        default:
          return json({ error: 'Not Found' }, 404);
      }
    } catch (err) {
      return json({ error: 'Belső hiba' }, 500);
    }
  },
};

// ---------------------------------------------------------------------------
// Proxy
// ---------------------------------------------------------------------------
function isPrivateHost(host) {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  const m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (m) {
    const [a, b] = [+m[1], +m[2]];
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  if (h.includes(':')) return true; // IPv6 literál: nem használunk, tiltjuk
  if (/^\d+$/.test(h) || /^0x/i.test(h)) return true; // decimális / hex IP trükkök
  return false;
}
const isIpLiteral = (h) => /^\d{1,3}(\.\d{1,3}){3}$/.test(h);
const needsRender = (u) => isIpLiteral(u.hostname) || (u.port !== '' && u.port !== '80' && u.port !== '443');

const RL = new Map();
function proxyRateOk(ip) {
  const min = Math.floor(Date.now() / 60000);
  const k = `${ip}:${min}`;
  const n = (RL.get(k) || 0) + 1;
  RL.set(k, n);
  if (RL.size > 5000) for (const key of RL.keys()) if (!key.endsWith(`:${min}`)) RL.delete(key);
  return n <= PROXY_RATE_PER_MIN;
}

async function renderRedirect(env, target, ua, ref) {
  const p = new URLSearchParams({ url: target });
  if (ua) p.set('ua', ua);
  if (ref) p.set('ref', ref);
  const exp = String(Math.floor(Date.now() / 1000) + SIGN_TTL_SEC);
  const sig = await sign(env, target, exp, ua, ref);
  if (sig) { p.set('exp', exp); p.set('sig', sig); }
  const be = await pickBackend(env);
  return new Response(null, { status: 302, headers: hdr({ Location: `${be.url}/api/proxy?${p}`, 'Cache-Control': 'no-store' }) });
}

async function handleProxy(request, url, env) {
  if (!['GET', 'HEAD'].includes(request.method)) return json({ error: 'Method not allowed' }, 405);
  if (!originOk(request)) return json({ error: 'Tiltott origin' }, 403);
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (!proxyRateOk(ip)) return json({ error: 'Túl sok kérés' }, 429);

  const target = url.searchParams.get('url') || '';
  const ua = url.searchParams.get('ua') || '';
  const ref = url.searchParams.get('ref') || '';
  if (!target || target.length > 4096 || ua.length > 512 || ref.length > 1024) return json({ error: 'Hibás paraméter' }, 400);
  let u;
  try { u = new URL(target); } catch { return json({ error: 'Érvénytelen url' }, 400); }
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) return json({ error: 'Csak http/https engedélyezett' }, 403);
  if (isPrivateHost(u.hostname) && !isIpLiteral(u.hostname)) return json({ error: 'Belső hálózati cím tiltva' }, 403);
  if (isIpLiteral(u.hostname) && isPrivateHost(u.hostname)) return json({ error: 'Belső hálózati cím tiltva' }, 403);

  const allowed = ALLOWED_HOSTS.has(u.hostname.toLowerCase()) ||
    await sigValid(env, target, url.searchParams.get('exp'), ua, ref, url.searchParams.get('sig'));
  if (!allowed) return json({ error: 'Nem engedélyezett host' }, 403);

  if (needsRender(u)) return renderRedirect(env, target, ua, ref);

  const headers = { 'User-Agent': ua || DEFAULT_UA, Accept: '*/*', 'Accept-Language': 'hu-HU,hu;q=0.9,en;q=0.8' };
  if (ref) { try { headers.Referer = ref; headers.Origin = new URL(ref).origin; } catch {} }
  const range = request.headers.get('Range');
  if (range) headers.Range = range;

  let up;
  try {
    up = await fetch(u.toString(), { method: request.method, headers, redirect: 'follow', signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
  } catch {
    return renderRedirect(env, target, ua, ref);
  }
  if (up.status === 403 && up.headers.get('cf-ray') && !/mpegurl/i.test(up.headers.get('content-type') || '')) {
    const txt = await up.clone().text().catch(() => '');
    if (txt.includes('1003')) return renderRedirect(env, target, ua, ref);
  }
  if (up.url) {
    try { const f = new URL(up.url); if (isPrivateHost(f.hostname)) return json({ error: 'Belső cím tiltva' }, 403); } catch {}
  }

  const ct = up.headers.get('Content-Type') || '';
  const finalUrl = up.url || u.toString();
  const isPlaylist = /mpegurl/i.test(ct) || PLAYLIST_RE.test(new URL(finalUrl).pathname);
  if (!up.ok) return new Response(null, { status: up.status, headers: hdr({ 'Cache-Control': 'no-store' }) });
  if (!isPlaylist && !MEDIA_CT_RE.test(ct)) return json({ error: 'Nem média tartalom' }, 415);
  const clen = parseInt(up.headers.get('Content-Length') || '0', 10);
  if (clen > (isPlaylist ? MAX_PLAYLIST : MAX_SEGMENT)) return json({ error: 'Túl nagy válasz' }, 413);

  if (isPlaylist && request.method === 'GET') {
    const text = await up.text();
    if (text.length > MAX_PLAYLIST) return json({ error: 'Túl nagy playlist' }, 413);
    if (!text.trimStart().startsWith('#EXTM3U')) return json({ error: 'Nem M3U8' }, 415);
    const self = `${url.protocol}//${url.host}`;
    return new Response(await rewriteM3u8(env, text, finalUrl, self, ua, ref), {
      status: up.status,
      headers: hdr({ 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-cache' }),
    });
  }

  const h = new Headers(hdr({ 'Cache-Control': 'no-cache' }));
  for (const k of ['Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges', 'Last-Modified', 'ETag']) {
    const v = up.headers.get(k); if (v) h.set(k, v);
  }
  return new Response(up.body, { status: up.status, headers: h });
}

async function rewriteM3u8(env, text, baseUrl, self, ua, ref) {
  const exp = String(Math.floor(Date.now() / 1000) + SIGN_TTL_SEC);
  const wrap = async (raw) => {
    const abs = new URL(raw, baseUrl).toString();
    const p = new URLSearchParams({ url: abs });
    if (ua) p.set('ua', ua);
    if (ref) p.set('ref', ref);
    const sig = await sign(env, abs, exp, ua, ref);
    if (sig) { p.set('exp', exp); p.set('sig', sig); }
    return `${self}/api/proxy?${p.toString()}`;
  };
  const lines = text.split('\n');
  return (await Promise.all(lines.map(async (line) => {
    const t = line.trim();
    if (!t) return line;
    if (t.startsWith('#')) {
      if (!t.includes('URI="')) return line;
      const parts = [];
      let last = 0;
      for (const m of t.matchAll(/URI="([^"]+)"/g)) {
        parts.push(t.slice(last, m.index), `URI="${await wrap(m[1])}"`);
        last = m.index + m[0].length;
      }
      parts.push(t.slice(last));
      return parts.join('');
    }
    return wrap(t);
  }))).join('\n');
}

// ---------------------------------------------------------------------------
// Hibajelentések (KV: REPORTS)
// ---------------------------------------------------------------------------
const RATE_LIMIT = 5;
const RATE_WINDOW_SEC = 600;
const MAX_BODY = 16 * 1024;
const REPORT_TTL_SEC = 60 * 60 * 24 * 90;

function clean(v, depth = 0) {
  if (v === null || typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') return v.replace(/<[^>]*>/g, '').replace(/[<>]/g, '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').slice(0, 2000);
  if (depth >= 4) return null;
  if (Array.isArray(v)) return v.slice(0, 50).map((x) => clean(x, depth + 1));
  if (typeof v === 'object') {
    const o = {};
    for (const k of Object.keys(v).slice(0, 60)) {
      const key = String(k).replace(/[^\w.-]/g, '').slice(0, 64);
      if (key && !['__proto__', 'constructor', 'prototype', 'id', 'receivedAt', 'country', 'colo'].includes(key)) o[key] = clean(v[k], depth + 1);
    }
    return o;
  }
  return null;
}

async function handleReport(request, url, env) {
  if (!env.REPORTS) return json({ success: false, error: 'REPORTS KV nincs beállítva' }, 503);

  if (request.method === 'GET') {
    const auth = request.headers.get('Authorization') || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!env.REPORT_TOKEN || !safeEqual(token, env.REPORT_TOKEN)) return json({ error: 'Nincs jogosultság' }, 401);
    const limit = Math.min(parseInt(url.searchParams.get('limit') || '50', 10) || 50, 200);
    const list = await env.REPORTS.list({ prefix: 'report:', limit: 1000 });
    const keys = list.keys.slice(0, limit);
    const reports = (await Promise.all(keys.map((k) => env.REPORTS.get(k.name, 'json')))).filter(Boolean);
    return json({ count: reports.length, total: list.keys.length, reports });
  }

  if (request.method !== 'POST') return json({ success: false, error: 'Method not allowed' }, 405);
  if (!originOk(request)) return json({ success: false, error: 'Tiltott origin' }, 403);
  if (!/application\/json|text\/plain/i.test(request.headers.get('Content-Type') || '')) return json({ success: false, error: 'JSON kell' }, 415);
  const len = parseInt(request.headers.get('Content-Length') || '0', 10);
  if (len > MAX_BODY) return json({ success: false, error: 'Túl nagy jelentés' }, 413);

  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const rlKey = `rl:${ip}`;
  const used = parseInt((await env.REPORTS.get(rlKey)) || '0', 10);
  if (used >= RATE_LIMIT) return json({ success: false, error: 'Túl sok jelentés, próbáld újra 10 perc múlva' }, 429);

  const raw = await request.text();
  if (raw.length > MAX_BODY) return json({ success: false, error: 'Túl nagy jelentés' }, 413);
  let data;
  try { data = JSON.parse(raw); } catch { return json({ success: false, error: 'Érvénytelen JSON' }, 400); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return json({ success: false, error: 'Érvénytelen adat' }, 400);

  const now = Date.now();
  const id = `${now.toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
  const report = { ...clean(data), id, receivedAt: new Date(now).toISOString(), country: request.cf?.country || null, colo: request.cf?.colo || null };
  const key = `report:${(9999999999999 - now).toString().padStart(13, '0')}:${id}`;
  await env.REPORTS.put(key, JSON.stringify(report), { expirationTtl: REPORT_TTL_SEC });
  await env.REPORTS.put(rlKey, String(used + 1), { expirationTtl: RATE_WINDOW_SEC });
  return json({ success: true, id });
}

// ---------------------------------------------------------------------------
// v4.6: Élő nézőszámláló – Durable Object (SQLite-alapú osztály, ingyenes csomag),
// az állapot CSAK memóriában van: nincs KV/tárhely írás, nincs napi írási limit.
// ---------------------------------------------------------------------------
const SID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const VIEWER_TTL_MS = 120000;
const HB_RL = new Map();
function hbRateOk(ip) {
  const min = Math.floor(Date.now() / 60000);
  const k = `${ip}:${min}`;
  const n = (HB_RL.get(k) || 0) + 1;
  HB_RL.set(k, n);
  if (HB_RL.size > 5000) for (const key of HB_RL.keys()) if (!key.endsWith(`:${min}`)) HB_RL.delete(key);
  return n <= 30; // IP-nként max 30 jelzés/perc (NAT mögött több néző)
}
const counterStub = (env) => env.VIEWERS.get(env.VIEWERS.idFromName('global'));

async function handleHeartbeat(request, env) {
  if (request.method !== 'POST') return json({ error: 'Method Not Allowed' }, 405);
  if (!originOk(request)) return json({ error: 'Forbidden' }, 403);
  const ip = request.headers.get('CF-Connecting-IP') || 'x';
  if (!hbRateOk(ip)) return json({ error: 'Túl sok kérés' }, 429);
  const raw = await request.text();
  if (raw.length > 512) return json({ error: 'Túl nagy' }, 413);
  let b; try { b = JSON.parse(raw); } catch { return json({ error: 'Hibás JSON' }, 400); }
  const sid = typeof b?.sid === 'string' ? b.sid : '';
  if (!SID_RE.test(sid)) return json({ error: 'Hibás sid' }, 400);
  let ch = typeof b?.ch === 'string' ? b.ch.replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 60) : '';
  const stop = b?.stop === true;
  // v4.8: névtelen készülék-azonosító + UA-ból kinyert típus, ország (IP-t NEM tárolunk)
  const dev = typeof b?.dev === 'string' && SID_RE.test(b.dev) ? b.dev : '';
  const info = parseUA(request.headers.get('User-Agent') || '');
  const country = (request.cf?.country || '').slice(0, 2);
  const r = await counterStub(env).fetch('https://do/hb', { method: 'POST', body: JSON.stringify({ sid, ch, stop, dev, country, ...info }) });
  return json(await r.json());
}
async function handleViewers(request, env) {
  if (request.method !== 'GET') return json({ error: 'Method Not Allowed' }, 405);
  const r = await counterStub(env).fetch('https://do/viewers');
  return json(await r.json());
}

function parseUA(ua) {
  let type = 'PC', os = 'Egyéb', br = 'Egyéb';
  if (/SmartTV|SMART-TV|Tizen|Web0S|webOS|HbbTV|BRAVIA|AFT[A-Z]|Android TV|GoogleTV|CrKey/i.test(ua)) type = 'TV';
  else if (/iPad|Tablet/i.test(ua) || (/Android/i.test(ua) && !/Mobile/i.test(ua))) type = 'Tablet';
  else if (/Mobi|iPhone|Android/i.test(ua)) type = 'Mobil';
  if (/iPhone/.test(ua)) os = 'iPhone (iOS)';
  else if (/iPad/.test(ua)) os = 'iPad (iOS)';
  else if (/Android/.test(ua)) os = 'Android';
  else if (/Tizen/i.test(ua)) os = 'Samsung Tizen';
  else if (/Web0S|webOS/i.test(ua)) os = 'LG webOS';
  else if (/Windows/.test(ua)) os = 'Windows';
  else if (/Mac OS X|Macintosh/.test(ua)) os = 'macOS';
  else if (/CrOS/.test(ua)) os = 'ChromeOS';
  else if (/Linux/.test(ua)) os = 'Linux';
  if (/Edg\//.test(ua)) br = 'Edge';
  else if (/OPR\/|Opera/.test(ua)) br = 'Opera';
  else if (/SamsungBrowser/.test(ua)) br = 'Samsung Internet';
  else if (/Firefox\/|FxiOS/.test(ua)) br = 'Firefox';
  else if (/CriOS|Chrome\//.test(ua)) br = 'Chrome';
  else if (/Safari\//.test(ua)) br = 'Safari';
  else if (/curl|node|bot|spider/i.test(ua)) br = 'Bot/egyéb';
  return { type, os, br };
}

async function handleViewStats(request, url, env) {
  if (request.method !== 'GET') return json({ error: 'Method Not Allowed' }, 405);
  const pin = request.headers.get('X-Stats-Pin') || '';
  if (!env.STATS_PIN || !safeEqual(pin, env.STATS_PIN)) return json({ error: 'Hibás PIN' }, 401);
  const days = Math.min(Math.max(parseInt(url.searchParams.get('days') || '30', 10) || 30, 1), 30);
  const r = await counterStub(env).fetch(`https://do/stats?days=${days}`);
  return json(await r.json());
}

const STATS_KEEP_MS = 30 * 86400000;   // v4.8: 30 nap megőrzés
const SESSION_GAP_MS = 3 * 60000;      // ennyi szünet után új nézési alkalom

export class ViewerCounter {
  constructor(state, env) {
    this.sessions = new Map();
    this.sql = state.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS watch (id INTEGER PRIMARY KEY AUTOINCREMENT, dev TEXT, ch TEXT, start INTEGER, last INTEGER, type TEXT, os TEXT, br TEXT, country TEXT)`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS watch_dev ON watch(dev, last)`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS watch_start ON watch(start)`);
    this.sql.exec(`DELETE FROM watch WHERE dev LIKE 'testdev%'`); // teszt-sorok törlése
    this.lastPrune = 0;
  }
  record(d) {
    if (!d.dev || !d.ch) return;
    const now = Date.now();
    const row = this.sql.exec(`SELECT id, ch, last FROM watch WHERE dev = ? ORDER BY last DESC LIMIT 1`, d.dev).toArray()[0];
    if (row && row.ch === d.ch && now - row.last < SESSION_GAP_MS) {
      this.sql.exec(`UPDATE watch SET last = ? WHERE id = ?`, now, row.id);
    } else {
      this.sql.exec(`INSERT INTO watch (dev, ch, start, last, type, os, br, country) VALUES (?,?,?,?,?,?,?,?)`,
        d.dev, d.ch, now, now, d.type || '', d.os || '', d.br || '', d.country || '');
    }
    if (now - this.lastPrune > 3600000) { this.lastPrune = now; this.sql.exec(`DELETE FROM watch WHERE last < ?`, now - STATS_KEEP_MS); }
  }
  stats(days) {
    const since = Date.now() - days * 86400000;
    const rows = this.sql.exec(`SELECT dev, ch, start, last, type, os, br, country FROM watch WHERE last >= ? ORDER BY start DESC LIMIT 5000`, since).toArray();
    const devices = {}, channels = {}, daily = {};
    const dayFmt = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Budapest', year: 'numeric', month: '2-digit', day: '2-digit' });
    for (const r of rows) {
      const dur = Math.max(r.last - r.start, 30000) / 1000; // min. 30 mp-nek számoljuk
      const d = devices[r.dev] || (devices[r.dev] = { dev: r.dev, type: r.type, os: r.os, br: r.br, country: r.country, totalSec: 0, firstSeen: r.start, lastSeen: r.last, sessions: [] });
      d.totalSec += dur; d.firstSeen = Math.min(d.firstSeen, r.start); d.lastSeen = Math.max(d.lastSeen, r.last);
      if (d.sessions.length < 50) d.sessions.push({ ch: r.ch, start: r.start, end: r.last, sec: Math.round(dur) });
      const c = channels[r.ch] || (channels[r.ch] = { ch: r.ch, totalSec: 0, devs: new Set(), sessions: 0 });
      c.totalSec += dur; c.devs.add(r.dev); c.sessions++;
      const day = dayFmt.format(new Date(r.start));
      const dd = daily[day] || (daily[day] = { day, totalSec: 0, devs: new Set(), sessions: 0 });
      dd.totalSec += dur; dd.devs.add(r.dev); dd.sessions++;
    }
    this.prune();
    const now = [];
    for (const [sid, v] of this.sessions) if (v.ch) now.push({ dev: v.dev || '', ch: v.ch, type: v.type || '', os: v.os || '', br: v.br || '', country: v.country || '', since: v.since || v.t });
    return {
      days, generatedAt: Date.now(), timeZone: 'Europe/Budapest', rows: rows.length,
      current: now,
      devices: Object.values(devices).map((d) => ({ ...d, totalSec: Math.round(d.totalSec) })).sort((a, b) => b.lastSeen - a.lastSeen),
      channels: Object.values(channels).map((c) => ({ ch: c.ch, totalSec: Math.round(c.totalSec), viewers: c.devs.size, sessions: c.sessions })).sort((a, b) => b.totalSec - a.totalSec),
      daily: Object.values(daily).map((d) => ({ day: d.day, totalSec: Math.round(d.totalSec), viewers: d.devs.size, sessions: d.sessions })).sort((a, b) => b.day.localeCompare(a.day)),
    };
  }
  prune() {
    const lim = Date.now() - VIEWER_TTL_MS;
    for (const [k, v] of this.sessions) if (v.t < lim) this.sessions.delete(k);
  }
  summary() {
    this.prune();
    const perChannel = {};
    for (const v of this.sessions.values()) if (v.ch) perChannel[v.ch] = (perChannel[v.ch] || 0) + 1;
    return { total: this.sessions.size, perChannel, windowSec: VIEWER_TTL_MS / 1000 };
  }
  async fetch(request) {
    const u = new URL(request.url);
    if (u.pathname === '/hb') {
      const d = await request.json();
      const { sid, ch, stop } = d;
      if (stop) this.sessions.delete(sid);
      else if (this.sessions.has(sid) || this.sessions.size < 20000) {
        const prev = this.sessions.get(sid);
        const since = prev && prev.ch === ch ? prev.since : Date.now();
        this.sessions.set(sid, { ch, t: Date.now(), since, dev: d.dev, type: d.type, os: d.os, br: d.br, country: d.country });
        try { this.record(d); } catch (e) {}
      }
    } else if (u.pathname === '/stats') {
      const days = parseInt(u.searchParams.get('days') || '30', 10) || 30;
      return new Response(JSON.stringify(this.stats(days)), { headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify(this.summary()), { headers: { 'Content-Type': 'application/json' } });
  }
}
