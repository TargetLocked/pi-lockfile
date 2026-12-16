/**
 * Git operations on package checkouts.
 *
 * Every call disables hooks (`core.hooksPath=/dev/null`) so that a tampered `.git/hooks`
 * in an existing checkout cannot run code during verification or checkout, and never
 * prompts for credentials.
 */

import { existsSync, mkdirSync } from "node:fs";
import { run } from "./proc.ts";

const GIT_ENV = {
	GIT_TERMINAL_PROMPT: "0",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_ADVICE: "0",
};

const SAFE = ["-c", "core.hooksPath=/dev/null", "-c", "advice.detachedHead=false", "-c", "init.defaultBranch=main"];

export async function git(args: string[], cwd?: string, timeoutMs?: number): Promise<string> {
	const { stdout } = await run("git", [...SAFE, ...args], { cwd, env: GIT_ENV, timeoutMs });
	return stdout.trim();
}

export async function headOf(dir: string): Promise<string | undefined> {
	if (!existsSync(dir)) return undefined;
	try {
		return await git(["rev-parse", "--verify", "HEAD^{commit}"], dir);
	} catch {
		return undefined;
	}
}

/** True when tracked files differ from HEAD. Untracked files such as node_modules are ignored. */
export async function isDirty(dir: string): Promise<boolean> {
	const out = await git(["status", "--porcelain", "--untracked-files=no", "--ignore-submodules"], dir);
	return out.length > 0;
}

export async function originOf(dir: string): Promise<string | undefined> {
	try {
		return await git(["remote", "get-url", "origin"], dir);
	} catch {
		return undefined;
	}
}

/** The commit a branch (or the default branch) points at upstream, without fetching. */
export async function remoteTip(url: string, ref: string | undefined): Promise<string> {
	const target = ref ?? "HEAD";
	const out = await git(["ls-remote", "--", url, target], undefined, 60_000);
	const lines = out.split("\n").filter(Boolean);
	const exact = lines.find((l) => {
		const name = l.split("\t")[1];
		return name === target || name === `refs/heads/${target}` || name === `refs/tags/${target}^{}`;
	});
	const line = exact ?? lines.find((l) => l.split("\t")[1] === `refs/tags/${target}`);
	if (!line) throw new Error(`${url} has no ref ${target}`);
	return line.split("\t")[0]!;
}

/**
 * Create a fresh checkout of `sha` from `url` in `dir`, which must not exist.
 * Fetches only that commit; falls back to a full fetch for hosts that refuse
 * fetching an unadvertised commit.
 */
export async function freshCheckout(dir: string, url: string, sha: string): Promise<void> {
	if (existsSync(dir)) throw new Error(`${dir} already exists`);
	mkdirSync(dir, { recursive: true });
	// The new repository must use the same object format as the remote: a 64-hex commit
	// id means SHA-256, a 40-hex one SHA-1. A mismatch makes the fetch fail.
	await git(["init", "-q", `--object-format=${sha.length === 64 ? "sha256" : "sha1"}`, dir]);
	await git(["remote", "add", "origin", url], dir);
	try {
		await git(["fetch", "-q", "--depth", "1", "--no-tags", "origin", sha], dir, 300_000);
	} catch {
		await git(["fetch", "-q", "--tags", "origin"], dir, 600_000);
	}
	try {
		await git(["cat-file", "-e", `${sha}^{commit}`], dir);
	} catch {
		throw new Error(`commit ${sha} is not available from ${url}`);
	}
	await git(["checkout", "-q", "--detach", "--force", sha], dir);
	const head = await headOf(dir);
	if (head !== sha) throw new Error(`checkout of ${sha} in ${dir} ended at ${head ?? "nothing"}`);
}
