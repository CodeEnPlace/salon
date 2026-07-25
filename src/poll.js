// In-process waiter registry. Hanging promises are cheap; this is why the
// deploy is pinned to a single instance — waiters live in one process's memory.
export const createWaiters = () => {
	const byRoom = new Map();

	const wake = (roomId) => {
		const set = byRoom.get(roomId);
		if (!set) return;
		byRoom.delete(roomId);
		for (const resolve of set) resolve();
	};

	// Resolves on the next message in the room, or on timeout — the caller
	// re-reads the DB either way, so a spurious wake is harmless.
	const wait = (roomId, timeoutMs) =>
		new Promise((resolve) => {
			const set = byRoom.get(roomId) ?? new Set();
			byRoom.set(roomId, set);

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
