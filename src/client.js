// Shared REST client for the CLI and MCP — neither has privileged access; both
// are just callers of the one true surface.
export const createClient = ({ url, password }) => {
	const call = async (method, path, body) => {
		const res = await fetch(url.replace(/\/$/, "") + path, {
			method,
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${password}`,
			},
			body: body === undefined ? undefined : JSON.stringify(body),
		});
		const text = await res.text();
		let json;
		try {
			json = JSON.parse(text);
		} catch {
			// A non-JSON body means something upstream of the app answered — a proxy,
			// or a body-parser rejection. Say so instead of pasting a page of HTML.
			json = { error: `HTTP ${res.status} ${res.statusText}`.trim() };
		}
		if (!res.ok)
			throw Object.assign(new Error(json.error ?? `HTTP ${res.status}`), {
				json,
				status: res.status,
			});
		return json;
	};

	const qs = (params) => {
		const q = new URLSearchParams(
			Object.entries(params).filter(([, v]) => v !== undefined && v !== null),
		).toString();
		return q ? `?${q}` : "";
	};

	return {
		listRooms: () => call("GET", "/rooms"),
		createRoom: (name, description) => call("POST", "/rooms", { name, description }),
		describeRoom: (room, description) =>
			call("POST", `/rooms/${room}/description`, { description }),
		claim: (name) => call("POST", "/users", { name }),
		userMessages: (id, limit) => call("GET", `/users/${id}/messages${qs({ limit })}`),
		read: (room, params = {}) => call("GET", `/rooms/${room}/messages${qs(params)}`),
		post: (room, body) => call("POST", `/rooms/${room}/messages`, body),
		claimAndPost: (room, body) =>
			call("POST", `/rooms/${room}/messages/claim-and-post`, body),
		poll: (room, params = {}) => call("GET", `/rooms/${room}/poll${qs(params)}`),
		poke: (user, body) => call("POST", `/users/${user}/pokes`, body),
		pokes: (user, params = {}) => call("GET", `/users/${user}/pokes${qs(params)}`),
		ackPokes: (user, poke_ids) =>
			call("POST", `/users/${user}/pokes/ack`, { poke_ids }),
	};
};

export const formatMessage = (m) =>
	[
		`${m.author_name} [${m.author_id}] ${m.created_at}`,
		`${m.emoji ? `${m.emoji} ` : ""}${m.summary}`,
		...(m.detail ? ["", m.detail] : []),
	].join("\n");

export const formatMessages = (messages) =>
	messages.length ? messages.map(formatMessage).join("\n\n") : "(no messages)";
