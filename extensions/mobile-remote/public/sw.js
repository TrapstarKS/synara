// Do not cache chats, credentials, API responses, or upstream bundles. Only the
// companion's own settings shell is kept, so a reply can be queued offline (#316).
const shellCache = "synara-mobile-shell-v1";
const shell = ["/mobile", "/mobile/app.js", "/mobile/style.css", "/mobile/theme.js"];
self.addEventListener("install", (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches
      .open(shellCache)
      .then((cache) => cache.addAll(shell))
      .catch(() => {}),
  );
});
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== self.location.origin) return;
  if (shell.includes(url.pathname)) event.respondWith(fromNetwork(event.request, url.pathname));
  else if (event.request.mode === "navigate")
    event.respondWith(fetch(event.request).catch(() => offlineShell(url)));
});
// Network first; the cached copy is only the offline fallback and stays current.
async function fromNetwork(request, path) {
  try {
    const response = await fetch(request);
    if (response.ok && response.type === "basic") {
      const copy = response.clone();
      caches
        .open(shellCache)
        .then((cache) => cache.put(path, copy))
        .catch(() => {});
    }
    return response;
  } catch (error) {
    const cached = await caches.match(path);
    if (cached) return cached;
    throw error;
  }
}
// A conversation link opened offline (for example from a notification) lands on
// the shell with that thread as the reply target.
async function offlineShell(url) {
  const thread = /^\/([\w-]{1,128})$/.exec(url.pathname)?.[1];
  if (thread && thread !== "mobile" && (await caches.match("/mobile")))
    return Response.redirect("/mobile?reply=" + encodeURIComponent(thread), 302);
  return (await caches.match("/mobile")) ?? Response.error();
}
self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data?.json() || {};
  } catch {}
  // Close push (#294): the thread was read on another client. It shows nothing, which some
  // browsers penalize (iOS may revoke the subscription after repeats), so the companion sends
  // it only to devices that received an alert for that thread.
  if (typeof data.close === "string" && data.close.startsWith("synara:")) {
    event.waitUntil(
      self.registration.getNotifications().then((shown) => {
        for (const notification of shown)
          if (notification.tag.startsWith(data.close)) notification.close();
      }),
    );
    return;
  }
  event.waitUntil(
    self.registration.showNotification(data.title || "Synara", {
      body: data.body || "Há uma atualização no seu trabalho.",
      icon: "/mobile/icon.png",
      tag: data.tag || "synara",
      ...(data.actionTitle ? { actions: [{ action: "open", title: data.actionTitle }] } : {}),
      data: { url: safePath(data.url) },
    }),
  );
});
function safePath(value) {
  try {
    const url = new URL(value || "/mobile", self.location.origin);
    return url.origin === self.location.origin ? url.pathname + url.search : "/mobile";
  } catch {
    return "/mobile";
  }
}
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = safePath(event.notification.data?.url);
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of windows)
        if (new URL(client.url).origin === self.location.origin) {
          await client.navigate(url);
          await client.focus();
          return;
        }
      await self.clients.openWindow(url);
    })(),
  );
});
