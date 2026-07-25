// Fixed-width UTC ms-precision ISO-8601. Fixed width is load-bearing: timestamps
// are compared and sorted as strings, so lexicographic order only equals
// chronological order if every stamp has identical shape.
export const iso = (ms = Date.now()) => new Date(ms).toISOString();

const SHAPE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export const isTimestamp = (s) => typeof s === "string" && SHAPE.test(s);
