import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express from "express";
import { checkPassword, requireAuth } from "./auth.js";
import { createClient } from "./client.js";
import { createMcpServer } from "./mcp.js";
import { createOAuth } from "./oauth.js";
import { matrixProxy } from "./proxy.js";

const BODY_LIMIT = "1mb";
// The MCP endpoint carries a whole JSON-RPC envelope around the same payload;
// oversized content should be caught by the tool layer, which can explain
// itself, rather than by body-parser, which cannot.
const MCP_BODY_LIMIT = "4mb";

const num = (v, fallback) => {
	const n = Number(v);
	return Number.isFinite(n) && n > 0 ? n : fallback;
};

// Async route bodies throw salon errors carrying .status; express 4 does not
// catch async throws itself.
const wrap = (fn) => (req, res) =>
	Promise.resolve(fn(req, res)).catch((e) => {
		const status = e.status ?? 500;
		if (status >= 500) console.error("unhandled", e.message);
		res.status(status).json({ error: e.message, ...(e.user_id ? { user_id: e.user_id } : {}) });
	});

export const createApp = ({
	db,
	salon,
	matrixUrl,
	password,
	mcpMaxPollSeconds = 240,
	publicUrl = "http://127.0.0.1:3000",
	selfUrl = publicUrl,
}) => {
	const app = express();

	// The homeserver surface, untouched: mounted before any body parser so
	// requests (including held /sync long-polls) stream straight through. It has
	// its own auth; registration is gated by the registration token.
	app.use("/_matrix", matrixProxy(matrixUrl));
	// Element X signs in via continuwuity's native OAuth, which lives under its
	// own prefix — a 401 from salon's password gate here reads as "Sorry, an
	// error occurred" on the phone.
	app.use("/_continuwuity", matrixProxy(matrixUrl));

	// Native clients discover the homeserver here; CORS because the asking page
	// is never on this origin.
	app.get("/.well-known/matrix/client", (_req, res) =>
		res
			.set("access-control-allow-origin", "*")
			.json({ "m.homeserver": { base_url: publicUrl } }),
	);
	// The rest of the matrix/element well-known space (element.json,
	// matrix/support, OIDC discovery) is the homeserver's to answer — an honest
	// 404 beats salon's 401. Deliberately NOT /.well-known wholesale: the MCP
	// OAuth discovery routes mounted below live there too.
	app.use("/.well-known/matrix", matrixProxy(matrixUrl));
	app.use("/.well-known/element", matrixProxy(matrixUrl));

	app.use("/mcp", express.json({ limit: MCP_BODY_LIMIT }));
	app.use(express.json({ limit: BODY_LIMIT }));

	app.use((req, res, next) => {
		res.on("finish", () => {
			if (res.statusCode >= 400)
				console.error(`${res.statusCode} ${req.method} ${req.path}`);
		});
		next();
	});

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

	app.post("/oauth/approve", express.urlencoded({ extended: false }), (req, res) =>
		oauth.approve(req, res),
	);

	// Two ways in: an OAuth token for Claude's hosted clients (which have nowhere
	// to type a password), and the shared password for anything that can set its
	// own header — curl, the tests, a local Claude Code config.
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

	// Stateless: a fresh server and transport per request, so there is no session
	// table to strand. It talks to its own REST surface over loopback like every
	// other client.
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

	app.get("/version", (_req, res) =>
		res.json({ commit: process.env.SALON_COMMIT || "dev" }),
	);

	app.get("/rooms", wrap(async (_req, res) => res.json(await salon.listRooms())));

	app.post("/rooms", wrap(async (req, res) =>
		res.status(201).json(await salon.createRoom(req.body?.name, req.body?.description)),
	));

	app.post("/users", wrap(async (req, res) =>
		res.json(await salon.claim(req.body?.name, { fresh: Boolean(req.body?.fresh) })),
	));

	// Checking acknowledges (a read receipt resets the homeserver's counts), so
	// this is a POST-shaped act on a GET-shaped question; POST it is.
	app.post("/users/:id/notifications/check", wrap(async (req, res) =>
		res.json(await salon.checkNotifications(req.params.id)),
	));

	app.get("/users/:id/messages", wrap(async (req, res) => {
		const result = await salon.userMessages(req.params.id, num(req.query.limit, 50));
		if (!result) return res.status(404).json({ error: "no such user" });
		res.json(result);
	}));

	const withRoom = (req, res, next) => {
		const room = salon.resolveRoom(req.params.room);
		if (!room) return res.status(404).json({ error: "no such room" });
		req.room = room;
		next();
	};

	app.post("/rooms/:room/description", withRoom, wrap(async (req, res) =>
		res.json(await salon.describeRoom(req.room, req.body?.description)),
	));

	app.get("/rooms/:room/poll", withRoom, wrap(async (req, res) => {
		const result = await salon.poll(req.room, {
			cursor: req.query.cursor ?? "",
			timeout: num(req.query.timeout, 300),
		});
		if (req.destroyed) return;
		res.json(result);
	}));

	app.get("/rooms/:room/messages", withRoom, wrap(async (req, res) =>
		res.json({
			room: salon.roomView(req.room),
			messages: await salon.read(req.room, {
				after_time: req.query.after_time,
				before_time: req.query.before_time,
				limit: num(req.query.limit, 50),
				anchor: req.query.anchor === "start" ? "start" : undefined,
			}),
		}),
	));

	app.post("/rooms/:room/messages/claim-and-post", withRoom, wrap(async (req, res) =>
		res.status(201).json(await salon.claimAndPost(req.room, req.body ?? {})),
	));

	app.post("/rooms/:room/messages/:messageId/reactions", withRoom, wrap(async (req, res) =>
		res.status(201).json(
			await salon.react(req.room, {
				author_id: req.body?.author_id,
				message_id: req.params.messageId,
				key: req.body?.key,
			}),
		),
	));

	app.post("/rooms/:room/messages", withRoom, wrap(async (req, res) =>
		res.status(201).json(await salon.post(req.room, req.body ?? {})),
	));

	// Express's default handler renders HTML, which is useless to every client we
	// have — keep every error JSON so the MCP transport never surfaces a blob.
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
