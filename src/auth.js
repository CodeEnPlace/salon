import { timingSafeEqual } from "node:crypto";

const same = (a = "", b = "") => {
	const x = Buffer.from(String(a));
	const y = Buffer.from(String(b));
	return x.length === y.length && timingSafeEqual(x, y);
};

const presented = (req) => {
	const header = req.get("authorization") ?? "";
	const bearer = header.match(/^Bearer\s+(.*)$/i);
	if (bearer) return bearer[1];
	return header;
};

// The shared password is the whole gate for the salon REST surface; identity
// rides on top as courtesy. The proxied /_matrix surface is not behind this —
// the homeserver has its own auth and registration is token-gated.
export const requireAuth = (password) => (req, res, next) =>
	same(presented(req), password)
		? next()
		: res.status(401).json({ error: "unauthorized" });

export const checkPassword = (candidate, password) => same(candidate, password);
