// Shows the notifications the server pushes, also while Blesus is closed.

self.addEventListener("push", (event) => {
  const message = event.data?.json() ?? {};
  event.waitUntil(
    self.registration.showNotification(message.title || "Blesus", {
      body: message.body,
      tag: message.tag,
      icon: "/app-icon-180.png",
      data: message.target,
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = event.notification.data;
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(([open]) => {
      if (open) {
        if (target) open.postMessage({ openMail: target });
        return open.focus();
      }
      return self.clients.openWindow(target ? `/#open=${encodeURIComponent(JSON.stringify(target))}` : "/");
    }),
  );
});
