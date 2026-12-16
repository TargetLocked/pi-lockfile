/**
 * Reading and patching pi's global settings.json.
 *
 * pi guards settings.json with proper-lockfile (a `settings.json.lock` directory) and,
 * when it saves, merges only the fields it changed in memory into the file on disk. So
 * pi-lockfile takes the same lock, rewrites only `packages` (and, when asked,
 * `npmCommand`), and leaves every other field as it found it.
 */

import { mkdirSync, readFileSync, renameSync, rmdirSync, statSync, writeFileSync, existsSync, utimesSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { classifySettingsSource } from "./source.ts";

export type SettingsPackage = string | { source: string; [key: string]: unknown };

const LOCK_STALE_MS = 10_000; // proper-lockfile's default
const LOCK_RETRY_MS = 25;
const LOCK_MAX_WAIT_MS = 5_000;

export function settingsPathOf(agentDir: string): string {
	return join(agentDir, "settings.json");
}

/** Take the same lock pi takes before touching settings.json. */
export async function withFileLock<T>(file: string, fn: () => T | Promise<T>, maxWaitMs = LOCK_MAX_WAIT_MS): Promise<T> {
	const lockDir = `${file}.lock`;
	mkdirSync(dirname(file), { recursive: true });
	const started = Date.now();
	for (;;) {
		try {
			mkdirSync(lockDir);
			break;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
			try {
				if (Date.now() - statSync(lockDir).mtimeMs > LOCK_STALE_MS) {
					rmdirSync(lockDir);
					continue;
				}
			} catch {
				continue; // released between mkdir and stat
			}
			if (Date.now() - started > maxWaitMs) throw new Error(`timed out waiting for ${lockDir}`);
			await new Promise((r) => setTimeout(r, LOCK_RETRY_MS));
		}
	}
	// Keep the lock fresh for proper-lockfile's staleness check while fn runs.
	const touch = setInterval(() => {
		try {
			const now = new Date();
			utimesSync(lockDir, now, now);
		} catch {}
	}, LOCK_STALE_MS / 2);
	try {
		return await fn();
	} finally {
		clearInterval(touch);
		try {
			rmdirSync(lockDir);
		} catch {}
	}
}

export function readJsonObject(path: string): Record<string, any> {
	if (!existsSync(path)) return {};
	const text = readFileSync(path, "utf-8");
	const doc = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
	if (typeof doc !== "object" || doc === null || Array.isArray(doc)) {
		throw new Error(`${path}: expected a JSON object`);
	}
	return doc;
}

export function writeFileAtomic(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${Date.now()}.tmp`);
	writeFileSync(tmp, content, "utf-8");
	renameSync(tmp, path);
}

export interface PackagesPlan {
	next: SettingsPackage[];
	/** Entries in settings that no lockfile pins. "store": a local path into pi-lockfile's own checkouts. */
	removed: { source: string; kind: "git" | "npm" | "store"; identity: string }[];
	/** Local-path entries, kept as they are. */
	keptLocal: string[];
	/** Our own entry, kept because no lockfile mentions it. */
	keptSelf?: string;
}

/**
 * Strict merge: the lockfiles own every npm and git entry, and every local path into
 * pi-lockfile's own store (`storeKeyOf` names those); other local paths survive.
 * Output order: our own entry, then lockfile order, then local paths in their original order.
 */
export function planPackages(
	current: SettingsPackage[],
	desired: { identity: string; entry: SettingsPackage }[],
	selfIdentity: string | undefined,
	storeKeyOf: (source: string) => string | undefined = () => undefined,
): PackagesPlan {
	const desiredIds = new Set(desired.map((d) => d.identity));
	const keptLocal: SettingsPackage[] = [];
	const removed: PackagesPlan["removed"] = [];
	let selfEntry: SettingsPackage | undefined;

	for (const pkg of current) {
		const source = sourceOf(pkg);
		if (source === undefined) continue; // malformed, drop it
		const kind = classifySettingsSource(source);
		const storeKey = kind.kind === "local" ? storeKeyOf(source) : undefined;
		if (storeKey !== undefined) {
			if (!desiredIds.has(storeKey)) removed.push({ source, kind: "store", identity: storeKey });
		} else if (kind.kind === "local" || kind.kind === "unknown") {
			keptLocal.push(pkg);
		} else if (kind.kind === "npm") {
			removed.push({ source, kind: "npm", identity: kind.name });
		} else if (desiredIds.has(kind.identity)) {
			// replaced by the lockfile's entry below
		} else if (selfIdentity !== undefined && kind.identity === selfIdentity) {
			selfEntry = pkg;
		} else {
			removed.push({ source, kind: "git", identity: kind.identity });
		}
	}

	const ordered = [...desired].sort((a, b) => Number(b.identity === selfIdentity) - Number(a.identity === selfIdentity));
	const next: SettingsPackage[] = [];
	if (selfEntry !== undefined) next.push(selfEntry);
	next.push(...ordered.map((d) => d.entry));
	next.push(...keptLocal);
	return {
		next,
		removed,
		keptLocal: keptLocal.map((p) => sourceOf(p)!),
		keptSelf: selfEntry === undefined ? undefined : sourceOf(selfEntry),
	};
}

export interface NpmCommandPlan {
	next?: string[];
	warning?: string;
}

/**
 * Make pi's own npm invocations skip lifecycle scripts. pi runs
 * `[command, ...args, ...installArgs]`, so the flag goes at the end of npmCommand: right
 * after the package manager, even when it is wrapped (`mise exec node@22 -- npm`).
 */
export function planNpmCommand(current: unknown): NpmCommandPlan {
	if (current === undefined) return { next: ["npm", "--ignore-scripts"] };
	if (!Array.isArray(current) || current.length === 0 || !current.every((x) => typeof x === "string")) {
		return { warning: "npmCommand in settings.json is malformed; pi's own installs may run lifecycle scripts" };
	}
	if (current.includes("--ignore-scripts")) return {};
	const last = basename(current[current.length - 1]!).replace(/\.(cmd|exe)$/i, "");
	if (last === "npm" || last === "pnpm") return { next: [...current, "--ignore-scripts"] };
	return {
		warning: `npmCommand ${JSON.stringify(current)} does not end in npm or pnpm, so pi-lockfile cannot add --ignore-scripts; pi's own installs may run lifecycle scripts`,
	};
}

export function sourceOf(pkg: unknown): string | undefined {
	if (typeof pkg === "string") return pkg;
	if (typeof pkg === "object" && pkg !== null && typeof (pkg as any).source === "string") return (pkg as any).source;
	return undefined;
}
