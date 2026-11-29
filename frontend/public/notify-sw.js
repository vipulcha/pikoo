// Pikoo's notification worker. Chrome on Android can't show a notification from
// the page itself, only from a service worker, so "session ended" notifications go
// through this one there.
//
// It only shows notifications and brings the tab back when one is tapped. It has no
// fetch handler and caches nothing, and it's registered under a scope no page lives
// at (/notify-sw/), so it can never change how a page loads.

self.addEventListener("install", () => self.skipWaiting());

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = event.notification.data && event.notification.data.url;
  event.waitUntil((async () => {
    const tabs = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const path = (u) => { try { return new URL(u).pathname; } catch { return ""; } };
    const tab = (url && tabs.find((t) => path(t.url) === path(url))) || tabs[0];
    if (tab) return tab.focus();
    if (url) return self.clients.openWindow(url);
  })());
});
