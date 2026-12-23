// driftnet's service worker: notifications only. It never caches pages or data (a catalogue can be
// private, and a cached copy would outlive signing out), so it has no fetch handler at all.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  let msg = {};
  try {
    msg = event.data ? event.data.json() : {};
  } catch {
    msg = { body: event.data ? event.data.text() : "" };
  }
  event.waitUntil(
    self.registration.showNotification(msg.title || "driftnet", {
      body: msg.body || "",
      tag: msg.tag || undefined,
      icon: "/icon-512.png",
      badge: "/icon-512.png",
      data: { url: typeof msg.url === "string" && msg.url.startsWith("/") && !msg.url.startsWith("//") ? msg.url : "/" },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = new URL(event.notification.data?.url || "/", self.location.origin).href;
  event.waitUntil(
    (async () => {
      const open = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const here = open.find((c) => new URL(c.url).origin === self.location.origin);
      if (here) {
        await here.focus();
        if (here.url !== url) here.navigate?.(url);
        return;
      }
      await self.clients.openWindow(url);
    })(),
  );
});
