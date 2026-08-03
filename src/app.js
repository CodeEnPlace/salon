import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import cookieParser from "cookie-parser";
import express from "express";
import { createClient } from "./client.js";
import { createMcpServer } from "./mcp.js";
import { createOAuth } from "./oauth.js";
import { COOKIE, checkPassword, requireAuth } from "./auth.js";

import {
	insertMessage,
	readAfter,
	readByAuthor,
	readMessages,
	validate,
} from "./core/messages.js";
import { createRoom, describeRoom, listRooms, resolveRoom } from "./core/rooms.js";
import { acknowledgePokes, pendingPokes, poke } from "./core/pokes.js";
import { claim, getUser } from "./core/users.js";
import { createWaiters } from "./poll.js";
import { createPush } from "./push.js";
import { commit } from "./version.js";

const BODY_LIMIT = "1mb";
// The MCP endpoint carries a whole JSON-RPC envelope around the same payload, and
// a body rejected by the parser is a transport error the model cannot act on. Give
// it headroom so oversized content is caught by the tool layer, which can explain
// itself, rather than by body-parser, which cannot.
const MCP_BODY_LIMIT = "4mb";

const num = (v, fallback) => {
	const n = Number(v);
	return Number.isFinite(n) && n > 0 ? n : fallback;
};

export const createApp = ({
	db,
	password,
	push = createPush({ db }),
	mcpMaxPollSeconds = 240,
	publicUrl = "http://127.0.0.1:3000",
	selfUrl = publicUrl,
}) => {
	const waiters = createWaiters();
	const app = express();
	app.use("/mcp", express.json({ limit: MCP_BODY_LIMIT }));
	app.use(express.json({ limit: BODY_LIMIT }));
	app.use(cookieParser());

	// Only failures get logged: a healthy salon should be silent, so anything in
	// `fly logs` is something that actually went wrong.
	app.use((req, res, next) => {
		res.on("finish", () => {
			if (res.statusCode >= 400)
				console.error(`${res.statusCode} ${req.method} ${req.path}`);
		});
		next();
	});

	app.post("/session", (req, res) => {
		if (!checkPassword(req.body?.password, password))
			return res.status(401).json({ error: "unauthorized" });
		res.cookie(COOKIE, password, {
			httpOnly: true,
			sameSite: "lax",
			maxAge: 365 * 24 * 60 * 60 * 1000,
			secure: req.secure || req.get("x-forwarded-proto") === "https",
		});
		res.json({ ok: true });
	});

	// The shell (landing page, app JS, service worker) is inert static assets and
	// must be reachable to *offer* the password prompt; every data route below
	// this line is authed.
	app.use(express.static(new URL("../public", import.meta.url).pathname));
	app.use(
		"/vendor/marked.js",
		express.static(
			new URL("../node_modules/marked/lib/marked.esm.js", import.meta.url).pathname,
		),
	);

	// Everything from here to `requireAuth` is deliberately outside the password
	// gate: an OAuth client has to be able to discover, register, and complete a
	// handshake before it holds any credential at all.
	const oauth = createOAuth({ db, password });
	const resourceUrl = new URL("/mcp", publicUrl);

	app.use(
		mcpAuthRouter({
			provider: oauth,
			issuerUrl: new URL(publicUrl),
			resourceServerUrl: resourceUrl,
			resourceName: "Salon",
		}),
	);

	// The consent form posts here; it is a browser form, not JSON.
	app.post("/oauth/approve", express.urlencoded({ extended: false }), (req, res) =>
		oauth.approve(req, res),
	);

	// Two ways in, because they serve different callers: an OAuth token for
	// Claude's hosted clients (which have nowhere to type a password), and the
	// shared password for anything that can set its own header — curl, the tests,
	// a local Claude Code config.
	const bearer = requireBearerAuth({
		verifier: oauth,
		resourceMetadataUrl: new URL(
			`/.well-known/oauth-protected-resource${resourceUrl.pathname}`,
			publicUrl,
		).href,
	});
	const mcpAuth = (req, res, next) => {
		const presented = (req.get("authorization") ?? "").match(/^Bearer\s+(.*)$/i)?.[1];
		if (presented && checkPassword(presented, password)) return next();
		return bearer(req, res, next);
	};

	// The MCP surface as a network endpoint, so a hosted Claude client can reach
	// it — the stdio server in bin/ needs a shell on the same machine, which
	// rules out phones. Stateless: a fresh server and transport per request, so
	// there is no session table to leak across the two-machine deploy story.
	// It speaks to itself over REST like every other client (§9).
	app.post("/mcp", mcpAuth, async (req, res) => {
		const server = createMcpServer({
			client: createClient({ url: selfUrl, password }),
			maxPollSeconds: mcpMaxPollSeconds,
		});
		const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
		res.on("close", () => {
			transport.close();
			server.close();
		});
		try {
			await server.connect(transport);
			await transport.handleRequest(req, res, req.body);
		} catch (e) {
			console.error("mcp", e.message);
			if (!res.headersSent) res.status(500).json({ error: "mcp transport failed" });
		}
	});

	app.use(requireAuth(password));

	// A PWA caches aggressively and updates invisibly; this is how you tell which
	// build the thing in your hand is actually running.
	app.get("/version", (_req, res) => res.json({ commit }));

	app.get("/rooms", (_req, res) => res.json({ rooms: listRooms(db) }));

	app.post("/rooms", (req, res) => {
		const result = createRoom(db, req.body?.name, req.body?.description);
		if (result.error)
			return res.status(result.status).json({ error: result.error });
		res.status(201).json(result);
	});

	app.post("/users", (req, res) => {
		const result = claim(db, req.body?.name);
		const { status = 200, error, ...rest } = result;
		res.status(status).json(error ? { error, ...rest } : rest);
	});

	app.get("/users/:id/messages", (req, res) => {
		const user = getUser(db, Number(req.params.id));
		if (!user) return res.status(404).json({ error: "no such user" });
		res.json({
			messages: readByAuthor(db, {
				author_id: user.id,
				limit: num(req.query.limit, 50),
			}),
		});
	});

	const withUser = (req, res, next) => {
		const user = getUser(db, Number(req.params.id));
		if (!user) return res.status(404).json({ error: "no such user" });
		req.user = user;
		next();
	};

	// A poke is durable (§5). Waking a waiter is a latency optimisation layered on
	// top of the row, never the delivery mechanism — the row is what makes it
	// survive a dropped connection or an agent that was not running at the time.
	app.post("/users/:id/pokes", withUser, (req, res) => {
		const room = req.body?.room == null ? null : resolveRoom(db, req.body.room);
		if (req.body?.room != null && !room)
			return res.status(404).json({ error: "no such room" });

		const result = poke(db, {
			target_id: req.user.id,
			from_id: req.body?.from_id ? Number(req.body.from_id) : null,
			room_id: room?.id ?? null,
			note: req.body?.note,
		});
		if (result.error) return res.status(result.status).json({ error: result.error });

		waiters.wake(`user:${req.user.id}`);
		res.status(201).json(result);
	});

	// `wait` is optional and bounded: with nothing pending the request holds for a
	// few seconds in case a poke lands, then returns empty. A caller that cannot
	// hold a connection just omits it and asks again later — same answer, later.
	app.get("/users/:id/pokes", withUser, async (req, res) => {
		const waitMs = Math.min(num(req.query.wait, 0) * 1000, 5 * 60 * 1000);
		const deadline = Date.now() + waitMs;

		for (;;) {
			const pokes = pendingPokes(db, req.user.id);
			if (pokes.length) return res.json({ user_id: req.user.id, pokes });
			const remaining = deadline - Date.now();
			if (remaining <= 0) return res.json({ user_id: req.user.id, pokes: [] });
			await waiters.wait(`user:${req.user.id}`, remaining);
			if (req.destroyed) return;
		}
	});

	app.post("/users/:id/pokes/ack", withUser, (req, res) =>
		res.json(acknowledgePokes(db, req.user.id, req.body?.poke_ids)),
	);

	// Every new message wakes foreground pollers (§5); web push (§8) is a
	// separate channel bolted on here later.
	const announce = (room, message) => {
		waiters.wake(`room:${room.id}`);
		push.notify(room, message).catch((e) => console.error("push", e));
	};

	app.get("/push/key", (_req, res) => res.json({ public_key: push.publicKey }));

	app.post("/push/subscribe", (req, res) => {
		if (!push.save(req.body?.subscription ?? req.body))
			return res.status(400).json({ error: "invalid subscription" });
		res.status(201).json({ ok: true });
	});

	const withRoom = (req, res, next) => {
		const room = resolveRoom(db, req.params.room);
		if (!room) return res.status(404).json({ error: "no such room" });
		req.room = room;
		next();
	};

	// The name is permanent (§2), so this is the one mutable thing about a room.
	app.post("/rooms/:room/description", withRoom, (req, res) => {
		const result = describeRoom(db, req.room, req.body?.description);
		if (result.error)
			return res.status(result.status).json({ error: result.error });
		res.json(result);
	});

	// Its own endpoint, not a flag on the read: the comparison here is strictly
	// greater, so an honest cursor at the tip blocks instead of returning itself.
	app.get("/rooms/:room/poll", withRoom, async (req, res) => {
		const cursor = req.query.cursor ?? "";
		const timeoutMs = Math.min(num(req.query.timeout, 300) * 1000, 30 * 60 * 1000);
		const deadline = Date.now() + timeoutMs;

		for (;;) {
			const messages = readAfter(db, { room_id: req.room.id, cursor });
			if (messages.length) return res.json({ room: req.room, messages });
			const remaining = deadline - Date.now();
			if (remaining <= 0) return res.json({ room: req.room, timed_out: true });
			await waiters.wait(`room:${req.room.id}`, remaining);
			if (req.destroyed) return;
		}
	});

	app.get("/rooms/:room/messages", withRoom, (req, res) => {
		res.json({
			room: req.room,
			messages: readMessages(db, {
				room_id: req.room.id,
				after_time: req.query.after_time,
				before_time: req.query.before_time,
				limit: num(req.query.limit, 50),
				// The escape hatch for anyone who genuinely wants to page from the
				// beginning; anything else falls through to the default.
				anchor: req.query.anchor === "start" ? "start" : undefined,
			}),
		});
	});

	// One transaction: name check + user insert + first message. All-or-nothing,
	// so two agents racing for the same name can't half-succeed.
	app.post("/rooms/:room/messages/claim-and-post", withRoom, (req, res) => {
		const { name, emoji, summary, detail } = req.body ?? {};
		const invalid = validate({ summary, emoji, detail });
		if (invalid) return res.status(invalid.status).json({ error: invalid.error });

		let outcome;
		try {
			outcome = db.transaction(() => {
				const claimed = claim(db, name);
				if (claimed.error) throw Object.assign(new Error(claimed.error), claimed);
				const message = insertMessage(db, {
					room_id: req.room.id,
					author_id: claimed.user_id,
					emoji,
					summary,
					detail,
				});
				return { user_id: claimed.user_id, message };
			})();
			announce(req.room, outcome.message);
		} catch (e) {
			return res
				.status(e.status ?? 500)
				.json({ error: e.message, ...(e.user_id ? { user_id: e.user_id } : {}) });
		}

		res.status(201).json({
			room: req.room,
			...outcome,
			messages: readMessages(db, {
				room_id: req.room.id,
				limit: num(req.body?.limit, 20),
				anchor: "end",
			}),
		});
	});

	app.post("/rooms/:room/messages", withRoom, (req, res) => {
		const { author_id, emoji, summary, detail } = req.body ?? {};
		const invalid = validate({ summary, emoji, detail });
		if (invalid) return res.status(invalid.status).json({ error: invalid.error });
		if (!getUser(db, Number(author_id)))
			return res.status(400).json({ error: "no such author_id" });

		const message = insertMessage(db, {
			room_id: req.room.id,
			author_id: Number(author_id),
			emoji,
			summary,
			detail,
		});
		announce(req.room, message);

		// Write-is-read: a post resolves as if the agent had then read the room,
		// anchored to the new end so the just-sent message is always included.
		res.status(201).json({
			room: req.room,
			message,
			messages: readMessages(db, {
				room_id: req.room.id,
				after_time: req.body?.after_time,
				limit: num(req.body?.limit, 20),
				anchor: "end",
			}),
		});
	});

	// Express's default handler renders HTML, which is useless to every client we
	// have — a body-parser rejection (an oversized payload, malformed JSON) reached
	// the MCP transport as an HTML blob and surfaced to the model as a nondescript
	// connection error rather than "your message was too big".
	app.use((err, _req, res, next) => {
		if (res.headersSent) return next(err);
		const status = err.status ?? err.statusCode ?? 500;
		const error =
			err.type === "entity.too.large"
				? `request too large: the body exceeds ${BODY_LIMIT}. Salon is for short messages — keep bulk content out of it.`
				: (err.message ?? "request failed");
		if (status >= 500) console.error("unhandled", err.message);
		res.status(status).json({ error });
	});

	return app;
};
