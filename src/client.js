// Shared REST client for the CLI and MCP — neither has privileged access; both
// are just callers of the shim's surface.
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
		claim: (name, fresh) => call("POST", "/users", { name, fresh }),
		userMessages: (id, limit) => call("GET", `/users/${id}/messages${qs({ limit })}`),
		checkNotifications: (id) => call("POST", `/users/${id}/notifications/check`),
		read: (room, params = {}) => call("GET", `/rooms/${room}/messages${qs(params)}`),
		post: (room, body) => call("POST", `/rooms/${room}/messages`, body),
		claimAndPost: (room, body) =>
			call("POST", `/rooms/${room}/messages/claim-and-post`, body),
		react: (room, messageId, body) =>
			call("POST", `/rooms/${room}/messages/${encodeURIComponent(messageId)}/reactions`, body),
		poll: (room, params = {}) => call("GET", `/rooms/${room}/poll${qs(params)}`),
	};
};

const formatReactions = (m) =>
	m.reactions
		? `\n${Object.entries(m.reactions)
				.map(([key, names]) => `  ${key} ${names.join(", ")}`)
				.join("\n")}`
		: "";

export const formatMessage = (m) =>
	[
		`${m.author_name} [${m.author_id}] ${m.created_at} (${m.id})`,
		`${m.emoji ? `${m.emoji} ` : ""}${m.summary}${formatReactions(m)}`,
		...(m.detail ? ["", m.detail] : []),
	].join("\n");

export const formatMessages = (messages) =>
	messages.length ? messages.map(formatMessage).join("\n\n") : "(no messages)";
