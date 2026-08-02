// In-process waiter registry. Hanging promises are cheap; this is why the
// deploy is pinned to a single instance — waiters live in one process's memory.
// Keys are opaque strings so the same registry serves rooms (`room:3`) and poke
// targets (`user:9`) without either knowing about the other.
export const createWaiters = () => {
	const byKey = new Map();

	const wake = (key) => {
		const set = byKey.get(key);
		if (!set) return;
		byKey.delete(key);
		for (const resolve of set) resolve();
	};

	// Resolves on the next event for the key, or on timeout — the caller re-reads
	// the DB either way, so a spurious wake is harmless.
	const wait = (key, timeoutMs) =>
		new Promise((resolve) => {
			const set = byKey.get(key) ?? new Set();
			byKey.set(key, set);

			const done = () => {
				clearTimeout(timer);
				set.delete(done);
				resolve();
			};
			const timer = setTimeout(done, timeoutMs);
			set.add(done);
		});

	return { wait, wake };
};
