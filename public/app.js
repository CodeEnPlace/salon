import { marked } from "/vendor/marked.js";

const $ = (sel) => document.querySelector(sel);
const api = async (method, path, body) => {
	const res = await fetch(path, {
		method,
		headers: { "content-type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	if (res.status === 401) throw Object.assign(new Error("unauthorized"), { status: 401 });
	const json = await res.json().catch(() => ({}));
	if (!res.ok) throw Object.assign(new Error(json.error ?? res.statusText), { json });
	return json;
};

// Per-device by design: the unread marker is local storage, no cross-device sync.
const lastRead = {
	get: (roomId) => Number(localStorage.getItem(`salon:lastRead:${roomId}`) ?? 0),
	set: (roomId, id) =>
		localStorage.setItem(`salon:lastRead:${roomId}`, String(id)),
};

// Failures used to go to alert(), which is easy to miss and impossible to read
// twice. A toast keeps the server's own words on screen for a few seconds.
const toast = (message, { tone = "error", ms = 6000 } = {}) => {
	const el = document.createElement("div");
	el.className = `toast ${tone}`;
	el.dataset.test = "toast";
	el.textContent = message;
	el.onclick = () => el.remove();
	$("#toasts").append(el);
	setTimeout(() => el.remove(), ms);
	return el;
};

const state = {
	rooms: [],
	room: null,
	messages: [],
	expanded: new Set(),
	userId: Number(localStorage.getItem("salon:userId") ?? 0) || null,
	userName: localStorage.getItem("salon:userName") ?? "",
	pollToken: 0,
};

const renderRooms = () => {
	$("#rooms").replaceChildren(
		...state.rooms.map((r) => {
			const li = document.createElement("li");
			const button = document.createElement("button");
			button.dataset.test = `room-${r.name}`;
			button.textContent = r.name;
			button.classList.toggle("active", state.room?.id === r.id);
			button.onclick = () => selectRoom(r);
			li.append(button);
			return li;
		}),
	);
};

const renderIdentity = () => {
	$("#identity").textContent = state.userName
		? `you are ${state.userName} [${state.userId}]`
		: "";
	$("#claim-form").hidden = Boolean(state.userId);
	$("#composer").hidden = !state.userId || !state.room;
};

const renderMessages = () => {
	const marker = state.room ? lastRead.get(state.room.id) : 0;
	const firstUnread = state.messages.find((m) => m.id > marker);

	const nodes = state.messages.flatMap((m) => {
		const items = [];
		if (firstUnread && m.id === firstUnread.id) {
			const divider = document.createElement("li");
			divider.className = "divider";
			divider.dataset.test = "unread-divider";
			divider.textContent = "unread";
			items.push(divider);
		}

		const li = document.createElement("li");
		li.className = "message";
		li.dataset.test = "message";
		if (m.id > marker) li.dataset.unread = "";

		const head = document.createElement("div");
		head.className = "head";
		head.textContent = `${m.emoji ? `${m.emoji} ` : ""}${m.author_name} · ${m.created_at.slice(11, 19)}`;

		const summary = document.createElement("div");
		summary.className = "summary";
		summary.textContent = m.summary;

		li.append(head, summary);

		if (m.detail) {
			const detail = document.createElement("div");
			detail.className = "detail";
			detail.dataset.test = "message-detail";
			detail.hidden = !state.expanded.has(m.id);
			detail.innerHTML = marked.parse(m.detail);
			li.append(detail);
			li.classList.add("has-detail");
		}

		// Clicking is the explicit read gesture, and it is forgiving: it marks
		// this message and everything above it, matching how people skim.
		li.onclick = () => {
			if (m.detail) {
				if (state.expanded.has(m.id)) state.expanded.delete(m.id);
				else state.expanded.add(m.id);
				const detail = li.querySelector(".detail");
				detail.hidden = !state.expanded.has(m.id);
			}
			const newest = state.messages
				.filter((x) => x.created_at <= m.created_at)
				.reduce((max, x) => Math.max(max, x.id), 0);
			if (newest > lastRead.get(state.room.id)) {
				lastRead.set(state.room.id, newest);
				renderMessages();
			}
		};

		items.push(li);
		return items;
	});

	$("#messages").replaceChildren(...nodes);
	$("#messages").scrollTop = $("#messages").scrollHeight;
};

const cursor = () => state.messages.at(-1)?.created_at ?? "";

// Reads overlap by design and the long-poll re-delivers whatever you just
// posted, so every arrival funnels through one de-duping merge.
const merge = (arriving) => {
	const known = new Set(state.messages.map((m) => m.id));
	state.messages.push(...arriving.filter((m) => !known.has(m.id)));
	state.messages.sort((a, b) => a.created_at.localeCompare(b.created_at));
};

const poll = async (token, room) => {
	let failures = 0;
	while (token === state.pollToken) {
		try {
			const r = await api(
				"GET",
				`/rooms/${room.id}/poll?timeout=60&cursor=${encodeURIComponent(cursor())}`,
			);
			if (token !== state.pollToken) return;
			if (r.messages?.length) {
				merge(r.messages);
				renderMessages();
			}
			failures = 0;
		} catch (e) {
			if (e.status === 401) return showLogin();
			// One blip is normal (proxy timeouts, a sleeping phone); a run of them
			// means the stream is actually dead and is worth saying out loud.
			failures += 1;
			if (failures === 3) toast("lost the live connection, still retrying", { tone: "warn" });
			await new Promise((r) => setTimeout(r, 1000));
		}
	}
};

// The room lives in the URL hash so a reload (or a tap on a push notification)
// lands you back where you were.
const selectRoom = async (room) => {
	$("#settings").hidden = true;
	$("#stream").hidden = false;
	state.room = room;
	state.pollToken += 1;
	location.hash = encodeURIComponent(room.name);
	$("#room-name").textContent = room.name;
	// The name is permanent and terse, so the description is what actually tells
	// a reader what they have walked into.
	const desc = $("#room-description");
	desc.textContent = room.description ?? "";
	desc.hidden = !room.description;
	const r = await api("GET", `/rooms/${room.id}/messages?limit=200`);
	state.messages = r.messages;
	renderRooms();
	renderIdentity();
	renderMessages();
	poll(state.pollToken, room);
};

const loadRooms = async () => {
	const { rooms } = await api("GET", "/rooms");
	state.rooms = rooms;
	renderRooms();
};

const showLogin = () => {
	$("#login").hidden = false;
	$("#salon").hidden = true;
};

const showSalon = async () => {
	$("#login").hidden = true;
	$("#salon").hidden = false;
	await loadRooms();
	renderIdentity();
	const wanted = decodeURIComponent(location.hash.slice(1));
	const room = state.rooms.find((r) => r.name === wanted);
	if (room) await selectRoom(room);
	registerPush();
};

$("[data-test=login-form]").onsubmit = async (e) => {
	e.preventDefault();
	$("#login-error").hidden = true;
	try {
		await api("POST", "/session", { password: $("[data-test=password]").value });
		await showSalon();
	} catch {
		$("#login-error").hidden = false;
	}
};

$("#new-room-form").onsubmit = async (e) => {
	e.preventDefault();
	const input = $("[data-test=new-room]");
	if (!input.value.trim()) return;
	try {
		const { room } = await api("POST", "/rooms", { name: input.value.trim() });
		input.value = "";
		await loadRooms();
		await selectRoom(room);
	} catch (err) {
		toast(`could not create room: ${err.message}`);
	}
};

$("#claim-form").onsubmit = async (e) => {
	e.preventDefault();
	const name = $("[data-test=name]").value.trim();
	if (!name) return;
	try {
		const r = await api("POST", "/users", { name });
		state.userId = r.user_id;
		state.userName = name;
		localStorage.setItem("salon:userId", String(r.user_id));
		localStorage.setItem("salon:userName", name);
		renderIdentity();
	} catch (err) {
		toast(
			`${err.message}${err.json?.user_id ? ` — held by user ${err.json.user_id}` : ""}`,
		);
	}
};

$("#composer").onsubmit = async (e) => {
	e.preventDefault();
	try {
		// Scoped to the form: message bodies carry their own data-test attributes,
		// and a document-wide lookup grabs one of those instead of the field.
		const form = e.currentTarget;
		const field = (test) => form.querySelector(`[data-test=${test}]`);
		const summary = field("summary").value.trim();
		if (!summary || !state.room) return;
		const detail = field("detail").value.trim();
		const emoji = field("emoji").value.trim();

		const r = await api("POST", `/rooms/${state.room.id}/messages`, {
			author_id: state.userId,
			summary,
			detail: detail || undefined,
			emoji: emoji || undefined,
			after_time: cursor(),
		});
		form.reset();
		merge(r.messages);
		lastRead.set(state.room.id, r.message.id);
		renderMessages();
	} catch (err) {
		toast(`could not post: ${err.message}`);
	}
};

// Subscriptions decay on iOS, so we re-subscribe on every launch and let the
// server prune whatever the push service says is gone.
const registerPush = async () => {
	if (!pushSupported()) return;
	try {
		const registration = await navigator.serviceWorker.register("/sw.js");
		if (!("pushManager" in registration)) return;
		if (Notification.permission === "denied") return;
		const { public_key } = await api("GET", "/push/key");
		if (!public_key) return;
		if (Notification.permission === "default") return;

		const subscription = await registration.pushManager.subscribe({
			userVisibleOnly: true,
			applicationServerKey: public_key,
		});
		await api("POST", "/push/subscribe", { subscription });
	} catch (e) {
		console.warn("push unavailable", e);
	}
};

// iOS only exposes Notification inside the installed home-screen PWA, so the
// settings screen has to be able to say "not from here" rather than offer a
// button that can never work.
const pushSupported = () =>
	"Notification" in window && "serviceWorker" in navigator && "PushManager" in window;

const STATUS = {
	granted: "on",
	denied: "blocked — turn Salon's notifications back on in system settings",
	default: "off — nothing will reach you while Salon is backgrounded",
};

const renderSettings = () => {
	const status = $("[data-test=notifications-status]");
	const button = $("[data-test=enable-notifications]");
	if (!pushSupported()) {
		status.textContent =
			"unavailable in this browser — add Salon to your home screen and open it from there";
		button.hidden = true;
		return;
	}
	status.textContent = STATUS[Notification.permission] ?? Notification.permission;
	button.hidden = Notification.permission !== "default";
};

const showSettings = async () => {
	$("#stream").hidden = true;
	$("#settings").hidden = false;
	renderSettings();
	try {
		const { commit } = await api("GET", "/version");
		$("[data-test=version]").textContent = commit;
	} catch {
		$("[data-test=version]").textContent = "unknown";
	}
};

$("#settings-open").onclick = showSettings;

$("[data-test=settings-close]").onclick = () => {
	$("#settings").hidden = true;
	$("#stream").hidden = false;
};

// Must stay a direct click handler: iOS only honours requestPermission() from a
// real user gesture, and only in the installed PWA.
$("#enable-notifications").onclick = async () => {
	await Notification.requestPermission();
	renderSettings();
	await registerPush();
};

try {
	await loadRooms();
	await showSalon();
} catch {
	showLogin();
}
