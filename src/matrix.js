// Thin Matrix client-server API client over fetch. No SDK: the shim needs a
// handful of endpoints, and matrix-js-sdk drags in crypto and store machinery
// built for long-lived interactive clients, not a stateless REST shim.
export const createMatrix = ({ url }) => {
	const call = async (method, path, { token, body, timeoutMs } = {}) => {
		const res = await fetch(url + path, {
			method,
			headers: {
				...(body !== undefined ? { "content-type": "application/json" } : {}),
				...(token ? { authorization: `Bearer ${token}` } : {}),
			},
			body: body === undefined ? undefined : JSON.stringify(body),
			signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
		});
		const json = await res.json().catch(() => ({}));
		if (!res.ok)
			throw Object.assign(
				new Error(json.error ?? json.errcode ?? `matrix HTTP ${res.status}`),
				{ status: res.status, errcode: json.errcode, session: json.session },
			);
		return json;
	};

	const qs = (params) => {
		const q = new URLSearchParams(
			Object.entries(params).filter(([, v]) => v !== undefined && v !== null),
		).toString();
		return q ? `?${q}` : "";
	};

	const txn = () => crypto.randomUUID();

	return {
		versions: () => call("GET", "/_matrix/client/versions"),

		// Registration is UIA: the first attempt may come back 401 carrying a
		// session id that the retried auth dict must include.
		register: async ({ username, password, regToken }) => {
			const attempt = (auth) =>
				call("POST", "/_matrix/client/v3/register", {
					body: {
						username,
						password,
						initial_device_display_name: "salon",
						...(auth ? { auth } : {}),
					},
				});
			const auth = { type: "m.login.registration_token", token: regToken };
			try {
				return await attempt(auth);
			} catch (e) {
				if (e.status === 401 && e.session)
					return attempt({ ...auth, session: e.session });
				throw e;
			}
		},

		login: ({ username, password }) =>
			call("POST", "/_matrix/client/v3/login", {
				body: {
					type: "m.login.password",
					identifier: { type: "m.id.user", user: username },
					password,
					initial_device_display_name: "salon",
				},
			}),

		createRoom: (token, body) =>
			call("POST", "/_matrix/client/v3/createRoom", { token, body }),

		join: (token, roomId) =>
			call("POST", `/_matrix/client/v3/join/${encodeURIComponent(roomId)}`, {
				token,
				body: {},
			}),

		setTopic: (token, roomId, topic) =>
			call(
				"PUT",
				`/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/m.room.topic`,
				{ token, body: { topic } },
			),

		send: (token, roomId, type, content) =>
			call(
				"PUT",
				`/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/${type}/${txn()}`,
				{ token, body: content },
			),

		messages: (token, roomId, { from, dir = "b", limit = 100, filter } = {}) =>
			call(
				"GET",
				`/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/messages${qs({
					from,
					dir,
					limit,
					filter: filter ? JSON.stringify(filter) : undefined,
				})}`,
				{ token },
			),

		event: (token, roomId, eventId) =>
			call(
				"GET",
				`/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/event/${encodeURIComponent(eventId)}`,
				{ token },
			),

		receipt: (token, roomId, eventId) =>
			call(
				"POST",
				`/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/receipt/m.read/${encodeURIComponent(eventId)}`,
				{ token, body: {} },
			),

		sync: (token, { since, timeout = 0, filter } = {}) =>
			call(
				"GET",
				`/_matrix/client/v3/sync${qs({
					since,
					timeout,
					filter: filter ? JSON.stringify(filter) : undefined,
				})}`,
				// The abort margin rides on top of the requested long-poll window so
				// a healthy held sync is never killed by its own client.
				{ token, timeoutMs: timeout + 30_000 },
			),
	};
};
