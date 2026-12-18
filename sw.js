/* Background cache for the chess site (a service worker).

   Repeat visits are served instantly from a saved snapshot of the page and its data; on every visit the
   worker asks the server whether a newer version exists and, if so, downloads it in the background.

   Safety rules:
   - A snapshot is only used when every file matches the SHA-256 listed in data/version.json. A partial or
     mismatched download is thrown away and the old snapshot (or the plain network) keeps being used.
   - A page keeps getting its data from the same snapshot its HTML came from, even if a newer one arrives
     while it is open, so the page and its numbers always belong together.
   - Any error while answering a request falls back to the normal network request.
   - Only this site's own page and data files are handled; everything else passes straight through.
   - Off-switch: publish data/version.json as {"disable": true} and every visitor's worker deletes its caches
     and removes itself on their next visit. */
const CORE = ["./", "data/stats.json", "data/style.json", "data/coach.json", "data/ratings.json", "data/improve.json", "data/games.json"];
const PREFIX = "chess-snap-", META = "chess-meta", MAX_GAMES = 300;
const BASE = self.registration.scope;
const abs = p => new URL(p, BASE).href;
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
const pinned = new Map();           // open page (client id) -> { v: the snapshot version its HTML came from, at: when }
const GRACE = 5000;                 // keep a pin at least this long, whatever the list of open pages says
let lastPage = null;                // { v, at }: the snapshot the most recent page load was served from
let off = false;                    // set once the off-switch has fired: from then on nothing is cached or served

// Reads use caches.match with a cache name: unlike caches.open, that never creates a cache as a side effect.
async function current() {
  if (off) return null;
  const r = await caches.match(abs("__current"), { cacheName: META });
  return r ? r.text() : null;
}
async function note(result) {       // the outcome of the last update check, for diagnosis (read by tools/sw_test.py)
  if (off) return;
  try { await (await caches.open(META)).put(abs("__last"), new Response(JSON.stringify({ at: Date.now(), result }))); } catch (e) {}
}
async function wipe() {
  for (const k of await caches.keys()) if (k === META || k.startsWith(PREFIX)) await caches.delete(k);
}
async function disable() {
  off = true;
  pinned.clear(); lastPage = null;
  await wipe();
  await self.registration.unregister();
  await wipe();                     // again, in case a request that was already under way re-created one
}
async function cleanup(keep) {      // delete snapshots that are neither current nor still in use by an open page
  const live = new Set((await self.clients.matchAll({ includeUncontrolled: true, type: "window" })).map(c => c.id));
  for (const [id, pin] of [...pinned]) if (!live.has(id) && Date.now() - pin.at > GRACE) pinned.delete(id);
  const used = new Set([keep, ...[...pinned.values()].map(pin => pin.v)]);
  // A page that has only just loaded may not have asked for its data yet, so it has no pin: keep its snapshot too.
  if (lastPage && Date.now() - lastPage.at < 15000) used.add(lastPage.v);
  try {
    await (await caches.open(META)).put(abs("__cleanup"), new Response(JSON.stringify({ at: Date.now(), keep, open: [...live].length,
      pins: [...pinned].map(([id, pin]) => [id.slice(0, 6), pin.v.slice(0, 6), Date.now() - pin.at, live.has(id)]) })));
  } catch (e) {}
  for (const k of await caches.keys()) if (k.startsWith(PREFIX) && !used.has(k.slice(PREFIX.length))) await caches.delete(k);
}
// Everything that creates, switches or deletes snapshots goes through this queue, one job at a time.
let queue = Promise.resolve();
const inTurn = job => { const p = queue.then(job); queue = p.catch(() => {}); return p; };
function tidyLater() {              // a later pass: by then a page that was being replaced has really gone
  return new Promise(r => setTimeout(r, GRACE + 1500))
    .then(() => inTurn(async () => { const cur = off ? null : await current(); if (cur) await cleanup(cur); }))
    .catch(() => {});
}
async function announce(msg) {
  for (const c of await self.clients.matchAll({ includeUncontrolled: true, type: "window" })) c.postMessage(msg);
}

let running = null;
const update = () => running || (running = inTurn(doUpdate)
  .then(r => note(r).then(() => r), e => note("failed: " + (e && e.message)).then(() => { throw e; }))
  .finally(() => { running = null; }));
async function doUpdate() {
  if (off) return "disabled";
  const vr = await fetch(abs("data/version.json"), { cache: "no-store" });
  if (!vr.ok) throw new Error("no version file");
  const live = await vr.json();
  if (live.disable === true) { await disable(); return "disabled"; }
  if (typeof live.v !== "string" || !/^[0-9a-f]{16,64}$/.test(live.v) || !live.files) throw new Error("bad version file");
  const cur = await current();
  if (cur === live.v) { await cleanup(cur); return "same"; }
  const name = PREFIX + live.v;
  const cache = await caches.open(name);
  const results = await Promise.allSettled(CORE.map(async p => {
    // First ask the server whether the browser's own copy is still current (cheap). If what comes back does not
    // match the checksum, the browser's copy was stale: download the file again from scratch before giving up.
    let r, buf;
    for (const mode of ["no-cache", "reload"]) {
      r = await fetch(abs(p), { cache: mode });
      if (!r.ok) throw new Error("download failed: " + p);
      buf = await r.arrayBuffer();
      if (hex(await crypto.subtle.digest("SHA-256", buf)) === live.files[p]) break;
      if (mode === "reload") throw new Error("checksum mismatch: " + p);
    }
    await cache.put(abs(p), new Response(buf, { headers: { "Content-Type": r.headers.get("Content-Type") || "application/octet-stream" } }));
  }));
  const failure = results.find(r => r.status === "rejected");
  if (failure || off) {             // every download has finished by now, so nothing can write to the cache after this
    await caches.delete(name);      // never keep a partial snapshot
    if (failure) throw failure.reason;
    return "disabled";
  }
  await (await caches.open(META)).put(abs("__current"), new Response(live.v));
  await cleanup(live.v);
  await announce({ type: "chess-updated", v: live.v, first: !cur });
  return "updated";
}

async function serve(e, key, isPage, isGame) {
  const req = e.request;
  try {
    let v = null;
    if (!isPage && e.clientId) {
      if (pinned.has(e.clientId)) v = pinned.get(e.clientId).v;
      else if (lastPage && Date.now() - lastPage.at < 15000) v = lastPage.v;      // a page that has just loaded: same snapshot as its HTML
      if (v && !(await caches.has(PREFIX + v))) v = null;
    }
    if (!v) v = await current();
    if (v) {
      if (isPage) lastPage = { v, at: Date.now() };
      else if (e.clientId && !pinned.has(e.clientId)) pinned.set(e.clientId, { v, at: Date.now() });
      const hit = await caches.match(abs(key), { cacheName: PREFIX + v });
      if (hit) return hit;
      if (isGame) {
        const r = await fetch(req);
        if (r.ok && !off && await caches.has(PREFIX + v)) {
          const copy = r.clone();
          caches.open(PREFIX + v).then(async c => { if ((await c.keys()).length < CORE.length + MAX_GAMES) await c.put(abs(key), copy); }).catch(() => {});
        }
        return r;
      }
    }
  } catch (err) { /* fall through to the network */ }
  return fetch(req);
}

self.addEventListener("install", e => { self.skipWaiting(); e.waitUntil(update().catch(() => {})); });
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", e => {
  const req = e.request;
  if (off || req.method !== "GET") return;
  const u = new URL(req.url);
  if (u.origin !== self.location.origin || !u.href.startsWith(BASE)) return;
  const rel = u.pathname.slice(new URL(BASE).pathname.length);
  const isPage = req.mode === "navigate" && (rel === "" || rel === "index.html");
  const isGame = /^data\/g\/\d{1,20}\.json$/.test(rel);
  if (!isPage && !isGame && !(CORE.includes(rel) && rel !== "./")) return;
  e.respondWith(serve(e, isPage ? "./" : rel, isPage, isGame));
  if (isPage) e.waitUntil(update().catch(() => {}).then(tidyLater));
});
