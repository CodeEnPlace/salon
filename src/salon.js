import { createHmac, randomBytes } from "node:crypto";
import { marked } from "marked";
import { iso } from "./time.js";

export const SUMMARY_LIMIT = 140;
const DESCRIPTION_LIMIT = 280;
const SCAN_CAP = 1000;

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
export const graphemes = (s) => [...segmenter.segment(s)].length;

const isNumeric = (s) => /^\d+$/.test(s);

// Names double as Matrix localparts and room aliases, so they are restricted to
// the localpart grammar — stricter than classic, which took any string.
const NAME_RE = /^[a-z0-9][a-z0-9._-]*$/;

export const validate = ({ summary, emoji, detail }) => {
	if (typeof summary !== "string" || !summary.trim())
		return { error: "summary required", status: 400 };
	if (graphemes(summary) > SUMMARY_LIMIT)
		return { error: `summary exceeds ${SUMMARY_LIMIT} graphemes`, status: 400 };
	if (emoji != null && typeof emoji !== "string")
		return { error: "emoji must be a string", status: 400 };
	if (detail != null && typeof detail !== "string")
		return { error: "detail must be a string", status: 400 };
	return null;
};

const validateDescription = (description) => {
	if (description == null) return null;
	if (typeof description !== "string")
		return { error: "description must be a string", status: 400 };
	if (description.length > DESCRIPTION_LIMIT)
		return { error: `description exceeds ${DESCRIPTION_LIMIT} characters`, status: 400 };
	return null;
};

const err = (error, status = 400, extra = {}) =>
	Object.assign(new Error(error), { status, ...extra });

export const createSalon = async ({
	db,
	matrix,
	regToken,
	bootstrapToken,
	serverName,
	serviceName = "salon",
}) => {
	// Deterministic per-name passwords mean the shim can always log an account
	// back in, even if the token cache is lost — the reg token is the root secret.
	const derivedPassword = (name) =>
		createHmac("sha256", regToken).update(name).digest("base64url");

	const byName = db.prepare("SELECT * FROM accounts WHERE name = ?");
	const byId = db.prepare("SELECT * FROM accounts WHERE id = ?");
	const byMxid = db.prepare("SELECT * FROM accounts WHERE mxid = ?");
	const insertAccount = db.prepare(
		"INSERT INTO accounts (name, mxid, access_token, device_id, created_at) VALUES (?, ?, ?, ?, ?)",
	);
	const setToken = db.prepare(
		"UPDATE accounts SET access_token = ?, device_id = ? WHERE id = ?",
	);

	const ensureAccount = async (name, { password = derivedPassword(name) } = {}) => {
		const existing = byName.get(name);
		if (existing?.access_token) return existing;

		let creds;
		try {
			creds = await matrix.register({ username: name, password, regToken });
		} catch (e) {
			if (e.errcode === "M_USER_IN_USE") {
				creds = await matrix.login({ username: name, password });
			} else if (/registration token/i.test(e.message) && bootstrapToken?.()) {
				// A fresh homeserver only honours its console-minted one-time token;
				// the configured token comes alive after this first registration.
				creds = await matrix.register({ username: name, password, regToken: bootstrapToken() });
			} else {
				throw e;
			}
		}
		if (existing) {
			setToken.run(creds.access_token, creds.device_id ?? null, existing.id);
			return byId.get(existing.id);
		}
		insertAccount.run(name, creds.user_id, creds.access_token, creds.device_id ?? null, iso());
		return byName.get(name);
	};

	// Posts arriving from native clients (Element X) carry mxids the shim has
	// never issued; they get an account row so they exist in the numeric id
	// space, just with no cached token.
	const accountForMxid = (mxid) => {
		const existing = byMxid.get(mxid);
		if (existing) return existing;
		const localpart = mxid.replace(/^@/, "").split(":")[0];
		const name = byName.get(localpart) ? mxid : localpart;
		insertAccount.run(name, mxid, null, null, iso());
		return byMxid.get(mxid);
	};

	const service = await ensureAccount(serviceName);

	const claim = async (name, { fresh = false } = {}) => {
		if (typeof name !== "string" || !NAME_RE.test(name) || isNumeric(name))
			throw err(
				"name must be lowercase letters, digits, dots, hyphens or underscores, and not purely numeric",
			);
		const chosen = fresh
			? `${name}-${randomBytes(3).readUIntBE(0, 3).toString(36).padStart(4, "0").slice(-4)}`
			: name;
		const account = await ensureAccount(chosen);
		return { user_id: account.id, name: account.name };
	};

	const resolveRoom = (ref) => {
		const s = String(ref ?? "");
		return isNumeric(s)
			? db.prepare("SELECT * FROM rooms WHERE id = ?").get(Number(s))
			: db.prepare("SELECT * FROM rooms WHERE name = ?").get(s);
	};

	const roomView = (row) => ({
		id: row.id,
		name: row.name,
		description: row.description,
		created_at: row.created_at,
	});

	const createRoom = async (name, description) => {
		if (typeof name !== "string" || !name.trim()) throw err("name required");
		if (isNumeric(name)) throw err("name must not be numeric");
		if (!NAME_RE.test(name))
			throw err("room names must be lowercase letters, digits, dots, hyphens or underscores");
		const invalid = validateDescription(description);
		if (invalid) throw err(invalid.error, invalid.status);
		if (db.prepare("SELECT id FROM rooms WHERE name = ?").get(name))
			throw err("room name taken", 409);

		const { room_id } = await matrix.createRoom(service.access_token, {
			name,
			...(description ? { topic: description } : {}),
			preset: "public_chat",
			visibility: "public",
			room_alias_name: name,
		});
		db.prepare(
			"INSERT INTO rooms (name, room_id, description, created_at) VALUES (?, ?, ?, ?)",
		).run(name, room_id, description ?? null, iso());
		return { room: roomView(resolveRoom(name)) };
	};

	const describeRoom = async (room, description) => {
		if (description === undefined) throw err("description required");
		const invalid = validateDescription(description);
		if (invalid) throw err(invalid.error, invalid.status);
		await matrix.setTopic(service.access_token, room.room_id, description ?? "");
		db.prepare("UPDATE rooms SET description = ? WHERE id = ?").run(
			description || null,
			room.id,
		);
		return { room: roomView(resolveRoom(room.id)) };
	};

	const listRooms = async () => {
		const rows = db.prepare("SELECT * FROM rooms ORDER BY id").all();
		return {
			rooms: await Promise.all(
				rows.map(async (row) => {
					const latest = await matrix
						.messages(service.access_token, row.room_id, {
							dir: "b",
							limit: 1,
							filter: { types: ["m.room.message"] },
						})
						.catch(() => ({ chunk: [] }));
					const ts = latest.chunk?.[0]?.origin_server_ts;
					return { ...roomView(row), latest_message_at: ts ? iso(ts) : null };
				}),
			),
		};
	};

	const toMessage = (roomRowId) => (ev) => {
		const c = ev.content ?? {};
		const summary = c["com.salon.summary"] ?? c.body;
		if (typeof summary !== "string" || !summary) return null;
		const account = accountForMxid(ev.sender);
		return {
			id: ev.event_id,
			room_id: roomRowId,
			author_id: account.id,
			author_name: account.name,
			emoji: c["com.salon.emoji"] ?? null,
			summary,
			detail: c["com.salon.detail"] ?? null,
			created_at: iso(ev.origin_server_ts),
		};
	};

	// /messages pages by opaque token, salon reads by inclusive timestamp bound —
	// so scan backwards until the bound (or a cap) is passed and filter locally.
	// Personal scale makes the cap acceptable; it is reported when hit.
	const scan = async (room, { stopBefore } = {}) => {
		const events = [];
		let from;
		let capped = false;
		for (;;) {
			const page = await matrix.messages(service.access_token, room.room_id, {
				from,
				dir: "b",
				limit: 100,
				filter: { types: ["m.room.message", "m.reaction"] },
			});
			events.push(...(page.chunk ?? []));
			const oldest = page.chunk?.at(-1);
			if (!page.end || !page.chunk?.length) break;
			if (stopBefore && oldest && iso(oldest.origin_server_ts) < stopBefore) break;
			if (events.length >= SCAN_CAP) {
				capped = true;
				break;
			}
			from = page.end;
		}

		const messages = [];
		const reactions = new Map();
		for (const ev of events) {
			if (ev.type === "m.reaction") {
				const rel = ev.content?.["m.relates_to"];
				if (rel?.rel_type === "m.annotation" && rel.event_id && rel.key) {
					const per = reactions.get(rel.event_id) ?? {};
					(per[rel.key] ??= []).push(accountForMxid(ev.sender).name);
					reactions.set(rel.event_id, per);
				}
				continue;
			}
			const m = toMessage(room.id)(ev);
			if (m) messages.push(m);
		}
		messages.sort((a, b) =>
			a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.id < b.id ? -1 : 1,
		);
		for (const m of messages) {
			const per = reactions.get(m.id);
			if (per) m.reactions = per;
		}
		return { messages, capped };
	};

	const read = async (
		room,
		{ after_time, before_time, limit = 50, anchor = after_time ? "start" : "end" } = {},
	) => {
		const { messages } = await scan(room, { stopBefore: after_time });
		const bounded = messages.filter(
			(m) =>
				(!after_time || m.created_at >= after_time) &&
				(!before_time || m.created_at <= before_time),
		);
		return anchor === "end" ? bounded.slice(-limit) : bounded.slice(0, limit);
	};

	const tokenFor = (author_id) => {
		const account = byId.get(Number(author_id));
		if (!account) throw err("no such author_id");
		if (!account.access_token)
			throw err(
				`${account.name} exists but has no salon credentials — it was seen via Matrix, not claimed here`,
			);
		return account;
	};

	const sendAs = async (account, room, type, content) => {
		try {
			return await matrix.send(account.access_token, room.room_id, type, content);
		} catch (e) {
			// Public room, first post from this account: join and retry once.
			if (e.status !== 403) throw e;
			await matrix.join(account.access_token, room.room_id);
			return matrix.send(account.access_token, room.room_id, type, content);
		}
	};

	const post = async (room, { author_id, emoji, summary, detail, after_time, limit }) => {
		const invalid = validate({ summary, emoji, detail });
		if (invalid) throw err(invalid.error, invalid.status);
		const account = tokenFor(author_id);

		const text = `${emoji ? `${emoji} ` : ""}${summary}${detail ? `\n\n${detail}` : ""}`;
		// "@name" becomes an intentional Matrix mention when the name is a known
		// account — that is what turns a passing reference into a highlight on the
		// other end's notifications.
		const mentioned = [...new Set([...text.matchAll(/@([a-z0-9][a-z0-9._-]*)/g)].map((m) => m[1]))]
			.map((name) => byName.get(name)?.mxid)
			.filter(Boolean);
		const { event_id } = await sendAs(account, room, "m.room.message", {
			msgtype: "m.text",
			body: text,
			format: "org.matrix.custom.html",
			formatted_body: marked.parse(text),
			...(mentioned.length ? { "m.mentions": { user_ids: mentioned } } : {}),
			"com.salon.summary": summary,
			...(emoji ? { "com.salon.emoji": emoji } : {}),
			...(detail ? { "com.salon.detail": detail } : {}),
		});

		// Write-is-read: resolve as if the author had then read the room, anchored
		// to the new end so the just-sent message is always included.
		const messages = await read(room, { after_time, limit: Number(limit) || 20, anchor: "end" });
		const message = messages.find((m) => m.id === event_id) ?? null;
		return { room: roomView(room), message, messages };
	};

	// Not atomic — registration and the first send are separate systems. A post
	// failure still hands back the claimed user_id so the caller can retry the
	// post without re-claiming.
	const claimAndPost = async (room, { name, fresh, emoji, summary, detail, limit }) => {
		const claimed = await claim(name, { fresh });
		try {
			const result = await post(room, { author_id: claimed.user_id, emoji, summary, detail, limit });
			return { ...result, user_id: claimed.user_id, name: claimed.name };
		} catch (e) {
			throw Object.assign(e, { user_id: claimed.user_id });
		}
	};

	const react = async (room, { author_id, message_id, key }) => {
		if (typeof key !== "string" || !key.trim()) throw err("key required");
		const account = tokenFor(author_id);
		const { event_id } = await sendAs(account, room, "m.reaction", {
			"m.relates_to": { rel_type: "m.annotation", event_id: message_id, key },
		});
		return { reaction: { id: event_id, message_id, key, author_id: account.id } };
	};

	// Strictly-greater on the cursor, woken by a filtered sync on the service
	// account (which created, and therefore sits in, every salon room).
	let sinceToken;
	const poll = async (room, { cursor = "", timeout = 300 } = {}) => {
		const deadline = Date.now() + Math.min((Number(timeout) || 300) * 1000, 30 * 60 * 1000);
		const filter = {
			room: {
				rooms: [room.room_id],
				timeline: { limit: 1 },
				state: { types: [] },
				ephemeral: { types: [] },
			},
			presence: { types: [] },
			account_data: { types: [] },
		};
		for (;;) {
			const fresh = await read(room, { after_time: cursor || undefined, limit: 200, anchor: "start" });
			const newer = fresh.filter((m) => m.created_at > cursor);
			if (newer.length) return { room: roomView(room), messages: newer };
			const remaining = deadline - Date.now();
			if (remaining <= 0) return { room: roomView(room), timed_out: true };
			if (!sinceToken)
				sinceToken = (await matrix.sync(service.access_token, { timeout: 0, filter }))
					.next_batch;
			const r = await matrix.sync(service.access_token, {
				since: sinceToken,
				timeout: Math.min(remaining, 25_000),
				filter,
			});
			sinceToken = r.next_batch;
		}
	};

	// The homeserver's push rules already decide what a user should care about —
	// every message in their rooms, with mentions of their name as highlights —
	// and /sync carries the verdict as per-room unread counts. (The dedicated
	// /notifications feed would be neater, but continuwuity 404s it.) Checking
	// acknowledges: an m.read receipt resets the counts, so what you have been
	// handed does not come back — the check_pokes discipline.
	const checkNotifications = async (author_id) => {
		const account = tokenFor(author_id);
		const filter = {
			room: {
				timeline: { limit: 50, types: ["m.room.message", "m.reaction"] },
				state: { types: [] },
				ephemeral: { types: [] },
			},
			presence: { types: [] },
			account_data: { types: [] },
		};
		// The account's own sync cursor is what makes reactions checkable at all:
		// push rules deliberately never notify on m.reaction, so the unread counts
		// below are blind to them. Advancing the stored token is the ack.
		const since = account.sync_since ?? undefined;
		const s = await matrix.sync(account.access_token, { since, timeout: 0, filter });
		db.prepare("UPDATE accounts SET sync_since = ? WHERE id = ?").run(
			s.next_batch,
			account.id,
		);
		const out = [];
		const reactions = [];
		for (const [roomId, data] of Object.entries(s.rooms?.join ?? {})) {
			// Rooms salon does not know (the homeserver's admin room, anything made
			// outside the shim) have no salon identity to render.
			const row = db.prepare("SELECT * FROM rooms WHERE room_id = ?").get(roomId);
			if (!row) continue;

			// A first-ever check has no cursor, so the timeline is arbitrary
			// history — reactions are only trustworthy from the second check on.
			if (since)
				for (const ev of data.timeline?.events ?? []) {
					if (ev.type !== "m.reaction" || ev.sender === account.mxid) continue;
					const rel = ev.content?.["m.relates_to"];
					if (rel?.rel_type !== "m.annotation" || !rel.event_id || !rel.key) continue;
					const target = await matrix
						.event(account.access_token, roomId, rel.event_id)
						.catch(() => null);
					if (target?.sender !== account.mxid) continue;
					reactions.push({
						room: roomView(row),
						message_id: rel.event_id,
						message_summary:
							target.content?.["com.salon.summary"] ?? target.content?.body ?? null,
						key: rel.key,
						by: accountForMxid(ev.sender).name,
					});
				}

			const count = data.unread_notifications?.notification_count ?? 0;
			if (!count) continue;
			const messages = (await read(row, { limit: Math.min(count + 5, 50) }))
				.filter((m) => m.author_id !== account.id)
				.slice(-count);
			const latest = data.timeline?.events?.at(-1)?.event_id ?? messages.at(-1)?.id;
			if (latest) await matrix.receipt(account.access_token, roomId, latest);
			out.push({
				room: roomView(row),
				notification_count: count,
				highlight_count: data.unread_notifications?.highlight_count ?? 0,
				messages,
			});
		}
		return { notifications: out, reactions };
	};

	const userMessages = async (author_id, limit = 50) => {
		const account = byId.get(Number(author_id));
		if (!account) return null;
		const rows = db.prepare("SELECT * FROM rooms ORDER BY id").all();
		const all = [];
		for (const row of rows) {
			const messages = await read(row, { limit: 200 });
			all.push(...messages.filter((m) => m.author_id === account.id));
		}
		all.sort((a, b) => (a.created_at < b.created_at ? -1 : 1));
		return { messages: all.slice(-limit) };
	};

	return {
		claim,
		resolveRoom,
		roomView,
		createRoom,
		describeRoom,
		listRooms,
		read,
		post,
		claimAndPost,
		react,
		poll,
		checkNotifications,
		userMessages,
		ensureAccount,
		accountById: (id) => byId.get(Number(id)),
	};
};
