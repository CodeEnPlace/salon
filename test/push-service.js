import { createECDH, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:https";

const b64 = (b) => b.toString("base64url");

// Stands in for Apple/Google's push service: a real HTTP endpoint that records
// what the server actually sent, and can reply "gone" to test pruning.
export const startPushService = async () => {
	const received = [];
	let status = 201;

	// web-push always speaks https, so the stand-in must too — hence the
	// committed self-signed pair and NODE_TLS_REJECT_UNAUTHORIZED in the server env.
	const tls = {
		key: readFileSync(new URL("fixtures/push-key.pem", import.meta.url)),
		cert: readFileSync(new URL("fixtures/push-cert.pem", import.meta.url)),
	};

	const server = createServer(tls, (req, res) => {
		const chunks = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => {
			received.push({
				path: req.url,
				headers: req.headers,
				body: Buffer.concat(chunks),
			});
			res.writeHead(status).end();
		});
	});
	await new Promise((r) => server.listen(0, "127.0.0.1", r));
	const port = server.address().port;

	const subscription = (id = "sub") => {
		const ecdh = createECDH("prime256v1");
		ecdh.generateKeys();
		return {
			endpoint: `https://127.0.0.1:${port}/${id}`,
			keys: {
				p256dh: b64(ecdh.getPublicKey()),
				auth: b64(randomBytes(16)),
			},
		};
	};

	return {
		received,
		subscription,
		gone: () => {
			status = 410;
		},
		ok: () => {
			status = 201;
		},
		stop: () => new Promise((r) => server.close(r)),
	};
};

// Throwaway pair, generated for tests only — never the deployed keys.
export const VAPID = {
	publicKey:
		"BBIBWxK4bXYf8Bv-b904QfWBaoiNPCLAJBmNIqQqhPfDiP5qET9QGHgNIvphyhOCL1Pi2y7s-dlhTwxUbcaE3H0",
	privateKey: "cpJM92aq2ndpQexmUJnJUncXYFIMVCFI8cBuZVbKXqg",
	subject: "mailto:test@example.com",
};

export const waitFor = async (predicate, ms = 2000) => {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		if (await predicate()) return true;
		await new Promise((r) => setTimeout(r, 20));
	}
	return false;
};
