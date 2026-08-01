import { execFileSync } from "node:child_process";

// The deployed image has no .git in it, so CI stamps the hash in as a build arg;
// a dev run has no build step at all and can just ask git directly.
const fromGit = () => {
	try {
		return execFileSync("git", ["rev-parse", "--short", "HEAD"], {
			cwd: new URL("..", import.meta.url).pathname,
			stdio: ["ignore", "pipe", "ignore"],
		})
			.toString()
			.trim();
	} catch {
		return "unknown";
	}
};

export const commit = process.env.SALON_COMMIT?.trim() || fromGit();
