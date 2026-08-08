import { request } from "node:http";

// A hand-rolled streaming proxy rather than a middleware dependency: the only
// hard requirement is that a held /sync long-poll streams through untouched,
// which any buffering middleware would break. Mounted before the body parsers
// for the same reason.
export const matrixProxy = (target) => {
	const { hostname, port } = new URL(target);
	return (req, res) => {
		const upstream = request(
			{
				hostname,
				port,
				method: req.method,
				path: req.originalUrl,
				headers: { ...req.headers, host: `${hostname}:${port}` },
			},
			(r) => {
				res.writeHead(r.statusCode, r.headers);
				r.pipe(res);
			},
		);
		upstream.on("error", () => {
			if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: "homeserver unreachable" }));
		});
		req.pipe(upstream);
	};
};
