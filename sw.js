const CACHE_NAME = "eletool-v1.4.2-share-fix";
const ASSETS = ["./", "./index.html", "./manifest.json", "./ipv-animation-importer.js", "./version.json"];
const SHARE_DB = "eletool-shared-files";
const SHARE_STORE = "incoming";

function saveSharedFile(file) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(SHARE_DB, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(SHARE_STORE)) db.createObjectStore(SHARE_STORE);
    };
    request.onerror = () => reject(request.error || new Error("No se pudo abrir el almacenamiento temporal."));
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction(SHARE_STORE, "readwrite");
      tx.objectStore(SHARE_STORE).put({ blob: file, name: file.name || "proyecto-compartido.ipv", type: file.type || "application/octet-stream" }, "pending-ipv");
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { const err = tx.error; db.close(); reject(err || new Error("No se pudo guardar el archivo compartido.")); };
    };
  });
}

self.addEventListener("install", event => {
  event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.addAll(ASSETS)));
  self.skipWaiting();
});

self.addEventListener("activate", event => {
  event.waitUntil(
    caches.keys().then(names => Promise.all(names.filter(name => name.startsWith("eletool-") && name !== CACHE_NAME).map(name => caches.delete(name))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", event => {
  const request = event.request;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.method === "POST" && url.pathname === new URL("./share-target/", self.registration.scope).pathname) {
    event.respondWith((async () => {
      try {
        const form = await request.formData();
        const candidates = form.getAll("ipvFiles").filter(value => value && typeof value.arrayBuffer === "function");
        const file = candidates.find(value => /\.ipv$/i.test(value.name || "")) || candidates[0];
        if (!file) throw new Error("No se recibió un archivo IPV.");
        await saveSharedFile(file);
        return Response.redirect(new URL("./?shared=ipv", self.registration.scope).toString(), 303);
      } catch (error) {
        const message = String(error && error.message || error);
        return new Response("No se pudo abrir el archivo compartido en ELETool: " + message, {status: 400, headers: {"Content-Type":"text/plain; charset=utf-8"}});
      }
    })());
    return;
  }

  if (request.method !== "GET") return;
  event.respondWith(
    fetch(request).then(response => {
      if (response && response.ok) {
        const copy = response.clone();
        caches.open(CACHE_NAME).then(cache => cache.put(request, copy)).catch(() => {});
      }
      return response;
    }).catch(() => caches.match(request).then(cached => cached || caches.match("./index.html")))
  );
});
