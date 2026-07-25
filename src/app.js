import cookieParser from "cookie-parser";
import express from "express";
import { COOKIE, checkPassword, requireAuth } from "./auth.js";
import { createRoom, listRooms } from "./core/rooms.js";

export const createApp = ({ db, password }) => {
	const app = express();
	app.use(express.json({ limit: "1mb" }));
	app.use(cookieParser());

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

	app.use(requireAuth(password));

	app.get("/rooms", (_req, res) => res.json({ rooms: listRooms(db) }));

	app.post("/rooms", (req, res) => {
		const result = createRoom(db, req.body?.name);
		if (result.error) return res.status(result.status).json({ error: result.error });
		res.status(201).json(result);
	});

	return app;
};
