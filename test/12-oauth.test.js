import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startServer } from "./harness.js";

// Claude's connector dialog offers a URL and OAuth credentials and nothing else
// — there is nowhere to type a bearer token — so a phone can only reach salon if
// this whole handshake works unattended, against a server it has never seen.
describe("oauth", () => {
	let server;

	const get = (path) => fetch(`${server.base}${path}`).then((r) => r.json());

	const register = async () => {
		const r = await fetch(`${server.base}/register`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				client_name: "Test Connector",
				redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
				token_endpoint_auth_method: "client_secret_post",
				grant_types: ["authorization_code", "refresh_token"],
				response_types: ["code"],
			}),
		});
		return { status: r.status, body: await r.json() };
	};

	// The browser half: fetch the consent page, then post the password back with
	// the hidden fields the server put there.
	const approve = async ({ client_id, redirect_uri, state, code_challenge, password }) => {
		const authorize = new URL(`${server.base}/authorize`);
		for (const [k, v] of Object.entries({
			client_id,
			redirect_uri,
			response_type: "code",
			code_challenge,
			code_challenge_method: "S256",
			state,
		}))
			authorize.searchParams.set(k, v);

		const page = await fetch(authorize).then((r) => r.text());
		assert.match(page, /name="code_challenge"/, "consent page should carry the PKCE challenge");

		const form = new URLSearchParams({
			client_id,
			redirect_uri,
			state,
			code_challenge,
			password,
		});
		return fetch(`${server.base}/oauth/approve`, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: form,
			redirect: "manual",
		});
	};

	const exchange = (body) =>
		fetch(`${server.base}/token`, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams(body),
		});

	before(async () => {
		server = await startServer();
	});
	after(async () => await server.stop());

	it("advertises authorization server metadata without a password", async () => {
		const meta = await get("/.well-known/oauth-authorization-server");
		assert.equal(meta.issuer, `${server.base}/`);
		assert.equal(meta.registration_endpoint, `${server.base}/register`);
		assert.ok(meta.code_challenge_methods_supported.includes("S256"));
	});

	it("advertises protected resource metadata for the mcp endpoint", async () => {
		const meta = await get("/.well-known/oauth-protected-resource/mcp");
		assert.equal(meta.resource, `${server.base}/mcp`);
		assert.deepEqual(meta.authorization_servers, [`${server.base}/`]);
	});

	// Without this a client has no way to discover that OAuth is even on offer.
	it("points an unauthenticated mcp caller at the resource metadata", async () => {
		const r = await fetch(`${server.base}/mcp`, { method: "POST" });
		assert.equal(r.status, 401);
		assert.match(
			r.headers.get("www-authenticate") ?? "",
			/resource_metadata="[^"]*\/\.well-known\/oauth-protected-resource\/mcp"/,
		);
	});

	it("registers a client dynamically", async () => {
		const { status, body } = await register();
		assert.equal(status, 201);
		assert.ok(body.client_id);
		assert.ok(body.client_secret);
		assert.deepEqual(body.redirect_uris, ["https://claude.ai/api/mcp/auth_callback"]);
	});

	it("refuses to issue a code for the wrong password", async () => {
		const { body: client } = await register();
		const verifier = randomBytes(32).toString("base64url");
		const res = await approve({
			client_id: client.client_id,
			redirect_uri: client.redirect_uris[0],
			state: "xyz",
			code_challenge: createHash("sha256").update(verifier).digest("base64url"),
			password: "wrong",
		});
		assert.equal(res.status, 401);
		assert.equal(res.headers.get("location"), null);
	});

	it("completes the authorization code flow with PKCE", async () => {
		const { body: client } = await register();
		const verifier = randomBytes(32).toString("base64url");
		const challenge = createHash("sha256").update(verifier).digest("base64url");

		const res = await approve({
			client_id: client.client_id,
			redirect_uri: client.redirect_uris[0],
			state: "xyz",
			code_challenge: challenge,
			password: server.password,
		});
		assert.equal(res.status, 302);

		const back = new URL(res.headers.get("location"));
		assert.equal(back.origin + back.pathname, client.redirect_uris[0]);
		assert.equal(back.searchParams.get("state"), "xyz");
		const code = back.searchParams.get("code");
		assert.ok(code);

		const tokens = await exchange({
			grant_type: "authorization_code",
			code,
			code_verifier: verifier,
			client_id: client.client_id,
			client_secret: client.client_secret,
			redirect_uri: client.redirect_uris[0],
		}).then((r) => r.json());

		assert.equal(tokens.token_type, "Bearer");
		assert.ok(tokens.access_token);
		assert.ok(tokens.refresh_token);

		// The point of all of it: that token opens the MCP endpoint.
		const mcp = new Client({ name: "test", version: "1.0.0" });
		await mcp.connect(
			new StreamableHTTPClientTransport(new URL(`${server.base}/mcp`), {
				requestInit: { headers: { authorization: `Bearer ${tokens.access_token}` } },
			}),
		);
		const { tools } = await mcp.listTools();
		assert.ok(tools.some((t) => t.name === "list_rooms"));
		await mcp.close();

		// A code is single-use, or a leaked redirect replays into a live token.
		const replay = await exchange({
			grant_type: "authorization_code",
			code,
			code_verifier: verifier,
			client_id: client.client_id,
			client_secret: client.client_secret,
			redirect_uri: client.redirect_uris[0],
		});
		assert.equal(replay.ok, false);

		// Claude re-authorizes silently off the refresh token; if that fails the
		// connector dies a month later instead of now.
		const refreshed = await exchange({
			grant_type: "refresh_token",
			refresh_token: tokens.refresh_token,
			client_id: client.client_id,
			client_secret: client.client_secret,
		}).then((r) => r.json());
		assert.ok(refreshed.access_token);
		assert.notEqual(refreshed.access_token, tokens.access_token);
	});

	it("rejects a code exchanged with the wrong PKCE verifier", async () => {
		const { body: client } = await register();
		const verifier = randomBytes(32).toString("base64url");
		const res = await approve({
			client_id: client.client_id,
			redirect_uri: client.redirect_uris[0],
			state: "xyz",
			code_challenge: createHash("sha256").update(verifier).digest("base64url"),
			password: server.password,
		});
		const code = new URL(res.headers.get("location")).searchParams.get("code");

		const bad = await exchange({
			grant_type: "authorization_code",
			code,
			code_verifier: randomBytes(32).toString("base64url"),
			client_id: client.client_id,
			client_secret: client.client_secret,
			redirect_uri: client.redirect_uris[0],
		});
		assert.equal(bad.ok, false);
	});

	it("still accepts the shared password on the mcp endpoint", async () => {
		const mcp = new Client({ name: "test", version: "1.0.0" });
		await mcp.connect(
			new StreamableHTTPClientTransport(new URL(`${server.base}/mcp`), {
				requestInit: { headers: { authorization: `Bearer ${server.password}` } },
			}),
		);
		assert.ok((await mcp.listTools()).tools.length > 0);
		await mcp.close();
	});
});
