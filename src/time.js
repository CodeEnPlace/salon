// Fixed-width UTC ms ISO-8601: compared and sorted as strings, so every
// timestamp must have an identical shape.
export const iso = (ms = Date.now()) => new Date(ms).toISOString();
