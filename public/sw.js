self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));

self.addEventListener("push", event => {
  let d = {};
  try { d = event.data.json(); } catch { d = { title: "Messenger", body: event.data ? event.data.text() : "" }; }
  event.waitUntil((async () => {
    await self.registration.showNotification(d.title || "Messenger", {
      body: d.body || "",
      icon: d.icon || "/messenger-icon-192.png",
      badge: d.badge || "/messenger-icon-192.png",
      tag: d.tag,                 // mỗi tin một tag riêng → không đè nhau
      data: d.data || { url: "/" }
    });
    try {
      const n = (await self.registration.getNotifications()).length;
      if (self.navigator.setAppBadge) await self.navigator.setAppBadge(n);
    } catch {}
  })());
});

self.addEventListener("notificationclick", event => {
  event.notification.close();
  event.waitUntil((async () => {
    try { if (self.navigator.clearAppBadge) await self.navigator.clearAppBadge(); } catch {}
    const url = (event.notification.data && event.notification.data.url) || "/";
    const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const c of all) { if ("focus" in c) return c.focus(); }
    return self.clients.openWindow(url);
  })());
});
