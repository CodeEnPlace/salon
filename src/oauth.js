import { randomBytes } from "node:crypto";
import { checkPassword } from "./auth.js";
import { iso } from "./time.js";

const ACCESS_TTL_S = 60 * 60 * 24 * 30;
const CODE_TTL_MS = 5 * 60 * 1000;

const token = () => randomBytes(32).toString("base64url");
const now = () => Math.floor(Date.now() / 1000);

const escape = (s) =>
	String(s).replace(
		/[&<>"']/g,
		(c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
	);

// The consent screen is the whole of salon's identity model: there are no user
// accounts, so "who are you" collapses to "do you know the password" (§10).
// Approval is a separate POST because the browser has to carry the answer.
const consentPage = ({ params, error }) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Connect to Salon</title>
<style>
	body { font-family: system-ui, sans-serif; display: grid; place-items: center; min-height: 100vh; margin: 0; background: #111; color: #eee; }
	form { display: flex; flex-direction: column; gap: 0.5rem; }
	input, button { font-size: 1rem; padding: 0.5rem; }
	#login-error { color: #f66; }
</style></head>
<body><main id="app"><section id="login">
	<h1>Salon</h1>
	<p>${escape(params.client_name || "An application")} wants to connect to your salon.</p>
	<form method="post" action="/oauth/approve">
		${Object.entries(params)
			.filter(([, v]) => v !== undefined && v !== null && v !== "")
			.map(([k, v]) => `<input type="hidden" name="${escape(k)}" value="${escape(v)}" />`)
			.join("\n\t\t")}
		<input type="password" name="password" placeholder="password" autocomplete="current-password" autofocus />
		<button type="submit">connect</button>
	</form>
	${error ? `<p id="login-error">${escape(error)}</p>` : ""}
</section></main></body></html>`;

export const createOAuth = ({ db, password }) => {
	const rowToClient = (row) =>
		row && {
			client_id: row.client_id,
			...(row.client_secret ? { client_secret: row.client_secret } : {}),
			redirect_uris: JSON.parse(row.redirect_uris),
			...JSON.parse(row.metadata),
		};

	const clientsStore = {
		getClient: (clientId) =>
			rowToClient(
				db.prepare("SELECT * FROM oauth_clients WHERE client_id = ?").get(clientId),
			),

		// Claude registers itself on first connect; there is nothing to approve
		// out of band, so registration is open and the password is still the gate.
		// The SDK has already minted client_id and client_secret — those are
		// stored in their own columns and must be kept out of the metadata blob,
		// or reading a client back overwrites the real secret with a stale copy.
		registerClient: (client) => {
			const { redirect_uris, client_id, client_secret, ...metadata } = client;
			db.prepare(
				`INSERT INTO oauth_clients
					(client_id, client_secret, client_name, redirect_uris, metadata, created_at)
				 VALUES (?, ?, ?, ?, ?, ?)`,
			).run(
				client_id,
				client_secret ?? null,
				client.client_name ?? null,
				JSON.stringify(redirect_uris),
				JSON.stringify(metadata),
				iso(),
			);
			return client;
		},
	};

	// Rendered rather than redirected: the SDK hands us the response object and
	// expects us to eventually redirect, so the password prompt lives here.
	const authorize = async (client, params, res) => {
		res.set("content-type", "text/html; charset=utf-8").send(
			consentPage({
				params: {
					client_id: client.client_id,
					client_name: client.client_name,
					redirect_uri: params.redirectUri,
					state: params.state,
					code_challenge: params.codeChallenge,
					scopes: params.scopes?.join(" "),
					resource: params.resource?.href,
				},
			}),
		);
	};

	// The form target. Wrong password re-renders rather than redirecting, so a
	// typo never burns the authorization request.
	const approve = (req, res) => {
		const b = req.body ?? {};
		if (!checkPassword(b.password, password))
			return res
				.status(401)
				.set("content-type", "text/html; charset=utf-8")
				.send(consentPage({ params: { ...b, password: undefined }, error: "wrong password" }));

		const client = clientsStore.getClient(b.client_id);
		if (!client || !client.redirect_uris.includes(b.redirect_uri))
			return res.status(400).json({ error: "invalid_request" });

		const code = token();
		db.prepare(
			`INSERT INTO oauth_codes
				(code, client_id, redirect_uri, code_challenge, resource, scopes, expires_at, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			code,
			b.client_id,
			b.redirect_uri,
			b.code_challenge ?? "",
			b.resource || null,
			b.scopes || null,
			Date.now() + CODE_TTL_MS,
			iso(),
		);

		const to = new URL(b.redirect_uri);
		to.searchParams.set("code", code);
		if (b.state) to.searchParams.set("state", b.state);
		res.redirect(to.href);
	};

	const takeCode = (clientId, code) => {
		const row = db.prepare("SELECT * FROM oauth_codes WHERE code = ?").get(code);
		if (!row || row.client_id !== clientId) throw new Error("invalid_grant");
		db.prepare("DELETE FROM oauth_codes WHERE code = ?").run(code);
		if (row.expires_at < Date.now()) throw new Error("invalid_grant");
		return row;
	};

	const issue = ({ clientId, resource, scopes }) => {
		const access = token();
		const refresh = token();
		const insert = db.prepare(
			`INSERT INTO oauth_tokens (token, kind, client_id, resource, scopes, expires_at, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
		);
		insert.run(access, "access", clientId, resource ?? null, scopes ?? null, now() + ACCESS_TTL_S, iso());
		insert.run(refresh, "refresh", clientId, resource ?? null, scopes ?? null, null, iso());
		return {
			access_token: access,
			token_type: "Bearer",
			expires_in: ACCESS_TTL_S,
			refresh_token: refresh,
			...(scopes ? { scope: scopes } : {}),
		};
	};

	return {
		clientsStore,
		authorize,
		approve,

		challengeForAuthorizationCode: async (client, code) => {
			const row = db.prepare("SELECT * FROM oauth_codes WHERE code = ?").get(code);
			if (!row || row.client_id !== client.client_id) throw new Error("invalid_grant");
			return row.code_challenge;
		},

		exchangeAuthorizationCode: async (client, code, _verifier, redirectUri) => {
			const row = takeCode(client.client_id, code);
			if (redirectUri && redirectUri !== row.redirect_uri) throw new Error("invalid_grant");
			return issue({
				clientId: client.client_id,
				resource: row.resource,
				scopes: row.scopes,
			});
		},

		exchangeRefreshToken: async (client, refreshToken, scopes) => {
			const row = db
				.prepare("SELECT * FROM oauth_tokens WHERE token = ? AND kind = 'refresh'")
				.get(refreshToken);
			if (!row || row.client_id !== client.client_id) throw new Error("invalid_grant");
			return issue({
				clientId: client.client_id,
				resource: row.resource,
				scopes: scopes?.join(" ") ?? row.scopes,
			});
		},

		verifyAccessToken: async (presented) => {
			const row = db
				.prepare("SELECT * FROM oauth_tokens WHERE token = ? AND kind = 'access'")
				.get(presented);
			if (!row) throw new Error("invalid_token");
			if (row.expires_at && row.expires_at < now()) {
				db.prepare("DELETE FROM oauth_tokens WHERE token = ?").run(presented);
				throw new Error("invalid_token");
			}
			return {
				token: presented,
				clientId: row.client_id,
				scopes: row.scopes ? row.scopes.split(" ") : [],
				expiresAt: row.expires_at ?? undefined,
				...(row.resource ? { resource: new URL(row.resource) } : {}),
			};
		},

		revokeToken: async (client, request) => {
			db.prepare("DELETE FROM oauth_tokens WHERE token = ? AND client_id = ?").run(
				request.token,
				client.client_id,
			);
		},
	};
};
