import { timingSafeEqual } from "node:crypto";

export const COOKIE = "salon_auth";

const same = (a = "", b = "") => {
	const x = Buffer.from(String(a));
	const y = Buffer.from(String(b));
	return x.length === y.length && timingSafeEqual(x, y);
};

const presented = (req) => {
	const header = req.get("authorization") ?? "";
	const bearer = header.match(/^Bearer\s+(.*)$/i);
	if (bearer) return bearer[1];
	if (header) return header;
	return req.cookies?.[COOKIE];
};

// Cookie and header are treated identically — the password is the whole gate,
// identity (§3) rides on top as courtesy.
export const requireAuth = (password) => (req, res, next) =>
	same(presented(req), password)
		? next()
		: res.status(401).json({ error: "unauthorized" });

export const checkPassword = (candidate, password) => same(candidate, password);
