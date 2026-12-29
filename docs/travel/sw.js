// 上鎖網頁的解密程式：GitHub 上只有加密檔（f/*.bin），這裡在裝置上解開再交給網頁。
const SCOPE = new URL(self.registration.scope).pathname, FILES = 'weblock-f:' + SCOPE, META = 'weblock-m:' + SCOPE, SLOT = 'raw:' + SCOPE;   // 每個上鎖資料夾各存各的
let KEY = null, MAN = null;
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(Promise.all([self.clients.claim(), caches.delete('weblock-f'), caches.delete('weblock-m')])));   // 後兩個是第一版的快取

// 鑰匙存成一般的位元組，在這裡再匯入。iPhone 的 Service Worker 讀不到網頁存的 CryptoKey 物件
const imp = (raw) => crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
const getRaw = () => new Promise((ok) => {
  const r = indexedDB.open('weblock', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('k');
  r.onerror = () => ok(null);
  r.onsuccess = () => { const d = r.result, q = d.transaction('k').objectStore('k').get(SLOT); q.onsuccess = () => { d.close(); ok(q.result || null); }; q.onerror = () => { d.close(); ok(null); }; };
});
const getKey = async () => { const r = await getRaw(); return r ? imp(r) : null; };
const open = async (key, buf) => crypto.subtle.decrypt({ name: 'AES-GCM', iv: buf.slice(0, 12) }, key, buf.slice(12));

// 「存到這台裝置」過的（mock/offline.js 會放 off 記號）：新版的檔案全部抓齊了，才換掉存著的目錄、清掉舊檔。
// 這樣有更新、還沒抓完就斷線時，仍然打得開上次存好的那一版
const parse = async (buf) => JSON.parse(new TextDecoder().decode(await open(KEY, buf)));
const slow = (p, ms) => Promise.race([p, new Promise((ok, no) => setTimeout(() => no(new Error('timeout')), ms))]);   // 連著 Wi-Fi 但沒有真的網路
let busy = null;
async function update(c, raw, man) {
  const fc = await caches.open(FILES), have = new Set((await fc.keys()).map(k => new URL(k.url).pathname)), keep = Object.values(man.files).map(x => SCOPE + 'f/' + x.f + '.bin'), miss = keep.filter(u => !have.has(u));
  for (let i = 0; i < miss.length; i += 6) await Promise.all(miss.slice(i, i + 6).map(async u => { const r = await fetch(u); if (!r.ok) throw new Error('fetch ' + r.status); await fc.put(u, r); }));
  await c.put('m', raw); const ks = new Set(keep);
  for (const u of have) if (!ks.has(u)) await fc.delete(u);
}
async function manifestOff(c, wait) {
  let r = null; const old = await c.match('m');
  try { r = await slow(fetch(SCOPE + 'm.bin', { cache: 'no-cache' }), old ? 5000 : 60000); if (!r.ok) r = null; } catch (e) { r = null; }
  if (!r) return (MAN = old ? await parse(await old.arrayBuffer()) : MAN);
  const raw = r.clone(), man = await parse(await r.arrayBuffer()), was = old ? await parse(await old.arrayBuffer()).catch(() => null) : null;
  if ((!was || was.v !== man.v) && !busy) { busy = update(c, raw, man).catch(() => {}).then(() => { busy = null; }); wait(busy); }
  return (MAN = man);
}
// 目錄檔：開頁面時抓最新的，斷線就用上次的
async function manifest(fresh, wait) {
  if (MAN && !fresh) return MAN;
  const c = await caches.open(META); if (await c.match('off')) return manifestOff(c, wait);
  let r = null;
  try { r = await fetch(SCOPE + 'm.bin', { cache: 'no-cache' }); if (r.ok) await c.put('m', r.clone()); else r = null; } catch (e) { r = null; }
  if (!r) r = await c.match('m'); if (!r) return MAN;
  const man = await parse(await r.arrayBuffer());
  if (!MAN || MAN.v !== man.v) {   // 有新版：清掉用不到的舊檔
    const keep = new Set(Object.values(man.files).map(x => SCOPE + 'f/' + x.f + '.bin')), fc = await caches.open(FILES);
    for (const k of await fc.keys()) if (!keep.has(new URL(k.url).pathname)) await fc.delete(k);
  }
  return (MAN = man);
}
async function blob(name) {
  const u = SCOPE + 'f/' + name + '.bin', c = await caches.open(FILES); let r = await c.match(u);
  if (!r) { r = await fetch(u); if (!r.ok) throw new Error('fetch ' + r.status); try { await c.put(u, r.clone()); } catch (e) {} }
  return open(KEY, await r.arrayBuffer());
}
async function serve(req, rel, search, wait) {
  const nav = req.mode === 'navigate';
  const lock = (why) => nav ? Response.redirect(SCOPE + '?go=' + encodeURIComponent(rel + search) + '&why=' + encodeURIComponent(why), 302) : new Response('locked', { status: 403 });
  if (!KEY || nav) { try { KEY = await getKey(); } catch (e) { return lock('key ' + e.name); } }
  if (!KEY) return lock('nokey');
  let man; try { man = await manifest(nav, wait); } catch (e) { return lock('open ' + e.name); }   // 密碼換過，解不開
  if (!man) return new Response('offline', { status: 503 });
  let p = rel; if (p === '' || p.endsWith('/')) p += 'index.html';
  let x = man.files[p];
  if (!x && man.files[p + '/index.html']) return Response.redirect(SCOPE + p + '/' + search, 302);
  if (!x && nav && man.moved && man.moved[p]) return Response.redirect(SCOPE + '?go=' + encodeURIComponent(rel + search), 302);   // 搬走的頁面：交給鎖頁轉過去
  if (!x) return new Response('not found', { status: 404 });
  const h = { 'Content-Type': x.t, 'Last-Modified': x.m, 'Cache-Control': 'no-store', 'Accept-Ranges': 'bytes' };
  if (req.method === 'HEAD') return new Response(null, { status: 200, headers: h });
  const buf = await blob(x.f), rg = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get('range') || '');
  if (rg && (rg[1] || rg[2])) {   // 影片、聲音分段讀取（iPhone 一定要）
    const n = buf.byteLength; let a = rg[1] ? +rg[1] : Math.max(0, n - +rg[2]), b = rg[1] && rg[2] ? Math.min(+rg[2], n - 1) : n - 1;
    if (a >= n) return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + n } });
    return new Response(buf.slice(a, b + 1), { status: 206, headers: Object.assign(h, { 'Content-Range': 'bytes ' + a + '-' + b + '/' + n, 'Content-Length': String(b - a + 1) }) });
  }
  return new Response(buf, { status: 200, headers: h });
}
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (u.origin !== location.origin || !u.pathname.startsWith(SCOPE) || !/^(GET|HEAD)$/.test(e.request.method)) return;
  const rel = decodeURIComponent(u.pathname.slice(SCOPE.length));
  if (SCOPE.endsWith('/mock/') && rel === '' && e.request.mode === 'navigate') return e.respondWith(door(e.request));
  if (rel === '' || rel === 'index.html' || rel === 'sw.js' || rel === 'm.bin' || rel.startsWith('f/')) return;   // 鎖頁和加密檔本身
  e.respondWith(serve(e.request, rel, u.search, (p) => e.waitUntil(p)));
});
// 模考沒網路時，從鎖頁的網址（/mock/）也進得去：存過的裝置直接轉到首頁
async function door(req) {
  const c = await caches.open(META), off = await c.match('off');
  try { return await (off ? slow(fetch(req), 5000) : fetch(req)); } catch (e) { if (off && await getRaw()) return Response.redirect(SCOPE + 'home/', 302); throw e; }
}
// 「這台裝置登出」：刪掉記住的密碼和快取
self.addEventListener('message', (e) => { if (e.data === 'lock') { KEY = MAN = null; e.waitUntil(Promise.all([caches.delete(FILES), caches.delete(META)])); } });
