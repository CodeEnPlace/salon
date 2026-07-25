// Every push must show a visible notification — iOS revokes the subscription
// otherwise — so there is deliberately no silent path through this listener.
self.addEventListener("push", (event) => {
	let data = {};
	try {
		data = event.data?.json() ?? {};
	} catch {
		data = {};
	}
	event.waitUntil(
		self.registration.showNotification(data.title ?? "Salon", {
			body: data.body ?? "new message",
			tag: `room-${data.room_id ?? "any"}`,
			data,
		}),
	);
});

// The push is only a doorbell: opening the app triggers a normal REST read.
self.addEventListener("notificationclick", (event) => {
	event.notification.close();
	event.waitUntil(
		clients.matchAll({ type: "window", includeUncontrolled: true }).then((all) => {
			const open = all.find((c) => "focus" in c);
			return open ? open.focus() : clients.openWindow("/");
		}),
	);
});

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(clients.claim()));
