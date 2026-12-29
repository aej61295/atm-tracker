// Offline support: the app's files are cached so it opens with no signal. Data lives in localStorage, not here.
const V = "atm-v29";
const FILES = ["./", "index.html", "app.css", "app.js", "config.js", "vendor/supabase.js", "manifest.webmanifest",
  "fonts/barlow-latin-400-normal.woff2", "fonts/barlow-latin-600-normal.woff2", "fonts/barlow-condensed-latin-700-normal.woff2",
  "icons/icon-192.png", "icons/apple-touch-icon.png"];
self.addEventListener("install", e => e.waitUntil(caches.open(V).then(c => c.addAll(FILES.map(f => new Request(f, { cache: "reload" })))).then(() => self.skipWaiting())));
self.addEventListener("activate", e => e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith("atm-") && k !== V).map(k => caches.delete(k)))).then(() => self.clients.claim())));
// network first so updates show right away; cache: "no-store" skips the browser's own 10-minute cache, so a new
// version shows up on the next open. No signal: the saved copy right away. Weak signal: after 3 seconds the saved
// copy, and for the next half minute saved copies right away (the app's files load one after another).
// An error page instead of the app (the site was taken down, or GitHub is having trouble): the saved copy.
let slowTill = 0;
const saved = req => caches.match(req).then(r => r || caches.match(req, { ignoreSearch: true }));
self.addEventListener("fetch", e => {
  if (e.request.method !== "GET" || new URL(e.request.url).origin !== location.origin) return;
  const net = fetch(e.request, { cache: "no-store" })
    .then(r => { if (r.status >= 400) return saved(e.request).then(s => s || r); if (!r.ok) return r; const c = r.clone(); return caches.open(V).then(x => x.put(e.request, c)).catch(() => {}).then(() => r); });
  e.waitUntil(net.catch(() => {}));   // a slow download still refreshes the saved copy for next time
  e.respondWith(new Promise(done => {
    let late = false;
    const slow = setTimeout(() => { late = true; saved(e.request).then(r => { if (r) { slowTill = Date.now() + 30000; done(r); } }); }, Date.now() < slowTill ? 0 : 3000);
    net.then(r => { clearTimeout(slow); if (!late) slowTill = 0; done(r); },
      () => { clearTimeout(slow); done(saved(e.request).then(r => r || caches.match("index.html"))); });
  }));
});
// "Money added" alerts, sent by supabase/functions/notify
self.addEventListener("push", e => {
  let d = {}; try { d = e.data.json(); } catch (x) {}
  e.waitUntil(self.registration.showNotification(d.title || "Money added to an ATM", { body: d.body || "Open the tracker to see it.", tag: d.tag, icon: "icons/icon-192.png", data: { hash: d.hash || "#atm" } }));
});
self.addEventListener("notificationclick", e => {
  e.notification.close();
  const url = new URL("index.html" + e.notification.data.hash, self.registration.scope).href;
  e.waitUntil(self.clients.matchAll({ type: "window" }).then(L => L.length ? L[0].navigate(url).then(c => c && c.focus()).catch(() => L[0].focus()) : self.clients.openWindow(url)));
});
