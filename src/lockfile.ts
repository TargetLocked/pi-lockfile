/**
 * Lockfiles: the files pi-lockfile enforces, each pinning packages to exact commits.
 *
 * A client subscribes to one or more lockfiles. They are merged as a union, and two
 * lockfiles that name the same package must agree on the exact entry, or the merge
 * fails and nothing is applied.
 *
 * An entry either installs a whole repository (pi's own git package handling), or, with
 * `path`, one package inside a monorepo, pinned on its own. A repository is either
 * installed whole or by paths, never both.
 */

import { type GitSource, identityOf, isCommitSha, parseGitSource, parseSubdir, STORE_DIR, worktreeNameOf } from "./source.ts";

export const LOCKFILE_VERSION = 1;

/** Resource filters copied as is into pi's settings entry. */
const FILTER_KEYS = ["extensions", "skills", "prompts", "themes"] as const;
type FilterKey = (typeof FILTER_KEYS)[number];

export interface LockfileEntry {
	source: GitSource;
	/** A package directory inside the repository (`packages/pi-foo`), for monorepos. */
	path?: string;
	/** pi resource filters (`extensions`, `skills`, `prompts`, `themes`) and `autoload`. */
	filters: Partial<Record<FilterKey, string[]>> & { autoload?: boolean };
	/** Dependencies whose install scripts may run (`npm rebuild <name>` after install). */
	allowBuilds: string[];
	/** Explicitly allowed to track a branch or the default branch instead of a commit. */
	unpinned: boolean;
	/** Which lockfile the entry came from, for messages. */
	origin: string;
}

export interface ParsedLockfile {
	origin: string;
	entries: LockfileEntry[];
}

const ENTRY_KEYS = new Set<string>([
	"source",
	"path",
	...FILTER_KEYS,
	"autoload",
	"allowBuilds",
	"unpinned",
	"note",
]);

const NPM_NAME_RE = /^(@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;

/** Validate one lockfile document. Throws with every problem found, not just the first. */
export function parseLockfile(doc: unknown, origin: string): ParsedLockfile {
	const errors: string[] = [];
	const fail = (msg: string) => errors.push(msg);

	if (!isObject(doc)) throw new Error(`${origin}: a lockfile must be a JSON object`);
	if (doc.lockfileVersion !== LOCKFILE_VERSION) {
		throw new Error(`${origin}: unsupported lockfileVersion ${JSON.stringify(doc.lockfileVersion)} (expected ${LOCKFILE_VERSION})`);
	}
	for (const key of Object.keys(doc)) {
		if (key !== "lockfileVersion" && key !== "packages" && key !== "$schema" && key !== "note") {
			fail(`unknown top-level key "${key}"`);
		}
	}
	if (!Array.isArray(doc.packages)) throw new Error(`${origin}: "packages" must be an array`);

	const entries: LockfileEntry[] = [];
	const seen = new Set<string>();
	doc.packages.forEach((raw: unknown, i: number) => {
		const where = `packages[${i}]`;
		if (!isObject(raw)) return fail(`${where}: must be an object with a "source"`);
		for (const key of Object.keys(raw)) {
			if (!ENTRY_KEYS.has(key)) fail(`${where}: unknown key "${key}"`);
		}
		const parsed = parseGitSource(raw.source as string);
		if (typeof parsed === "string") return fail(`${where}: ${parsed}`);

		const unpinned = raw.unpinned === true;
		if (raw.unpinned !== undefined && typeof raw.unpinned !== "boolean") fail(`${where}: "unpinned" must be a boolean`);
		if (!unpinned && !isCommitSha(parsed.ref)) {
			fail(`${where}: ${parsed.raw} must pin a full commit SHA, or set "unpinned": true to allow tracking a branch`);
		}
		if (unpinned && isCommitSha(parsed.ref)) {
			fail(`${where}: ${parsed.raw} pins a commit, so "unpinned" is not needed`);
		}

		let path: string | undefined;
		if (raw.path !== undefined) {
			const sub = parseSubdir(raw.path);
			if (typeof sub === "object") path = sub.path;
			else fail(`${where}: ${sub}`);
		}

		const key = keyOf(parsed, path);
		if (seen.has(key)) fail(`${where}: ${key} appears more than once`);
		seen.add(key);

		const filters: LockfileEntry["filters"] = {};
		for (const key of FILTER_KEYS) {
			const value = raw[key];
			if (value === undefined) continue;
			if (!isStringArray(value)) {
				fail(`${where}: "${key}" must be an array of strings`);
				continue;
			}
			filters[key] = [...value];
		}
		if (raw.autoload !== undefined) {
			if (typeof raw.autoload !== "boolean") fail(`${where}: "autoload" must be a boolean`);
			else filters.autoload = raw.autoload;
		}

		let allowBuilds: string[] = [];
		if (raw.allowBuilds !== undefined) {
			if (!isStringArray(raw.allowBuilds)) {
				fail(`${where}: "allowBuilds" must be an array of package names`);
			} else {
				for (const name of raw.allowBuilds) {
					if (!NPM_NAME_RE.test(name)) fail(`${where}: "${name}" in allowBuilds is not an npm package name`);
				}
				allowBuilds = [...raw.allowBuilds];
			}
		}
		if (raw.note !== undefined && typeof raw.note !== "string") fail(`${where}: "note" must be a string`);

		entries.push({ source: parsed, ...(path !== undefined ? { path } : {}), filters, allowBuilds, unpinned, origin });
	});
	errors.push(...repositoryProblems(entries));

	if (errors.length > 0) {
		throw new Error(`${origin}: invalid lockfile\n  - ${errors.join("\n  - ")}`);
	}
	return { origin, entries };
}

/** Union of several lockfiles. Throws if two disagree about the same package or repository. */
export function mergeLockfiles(lockfiles: ParsedLockfile[]): LockfileEntry[] {
	const byId = new Map<string, LockfileEntry>();
	const conflicts: string[] = [];
	for (const lockfile of lockfiles) {
		for (const entry of lockfile.entries) {
			const id = entryKeyOf(entry);
			const existing = byId.get(id);
			if (!existing) {
				byId.set(id, entry);
				continue;
			}
			if (!sameEntry(existing, entry)) {
				conflicts.push(`${id}: ${existing.origin} has ${describe(existing)}, ${entry.origin} has ${describe(entry)}`);
			}
		}
	}
	const merged = [...byId.values()];
	if (conflicts.length === 0) conflicts.push(...repositoryProblems(merged, true));
	if (conflicts.length > 0) {
		throw new Error(`lockfiles disagree, nothing applied:\n  - ${conflicts.join("\n  - ")}`);
	}
	return merged;
}

/** A repository is locked whole or by `path`, never both. */
function repositoryProblems(entries: LockfileEntry[], merged = false): string[] {
	const byRepo = new Map<string, LockfileEntry[]>();
	for (const e of entries) {
		const id = identityOf(e.source);
		byRepo.set(id, [...(byRepo.get(id) ?? []), e]);
	}
	const problems: string[] = [];
	for (const [id, group] of byRepo) {
		const from = merged ? ` (${[...new Set(group.map((e) => e.origin))].join(", ")})` : "";
		if (group.some((e) => e.path === undefined) && group.some((e) => e.path !== undefined)) {
			problems.push(`${id} is listed both whole and by "path"${from}; use one or the other`);
		}
	}
	return problems;
}

/** How a package is told apart: the repository, plus `//path` for a package inside it. */
export function keyOf(source: GitSource, path?: string): string {
	return path === undefined ? identityOf(source) : `${identityOf(source)}//${path}`;
}

export function entryKeyOf(entry: LockfileEntry): string {
	return keyOf(entry.source, entry.path);
}

/**
 * The `packages` entry pi should see for a lockfile entry. A `path` entry becomes a local
 * path into the worktree pi-lockfile keeps for its commit, relative to the agent
 * directory (pi resolves user scope local paths from there and loads them in place), so
 * it needs the commit the entry resolved to.
 */
export function toSettingsEntry(entry: LockfileEntry, commit?: string): string | { source: string; [key: string]: unknown } {
	let source = entry.source.raw;
	if (entry.path !== undefined) {
		if (!commit) throw new Error(`${entryKeyOf(entry)}: no commit to point pi at`);
		source = storeSettingsSourceOf(entry.source, commit, entry.path);
	}
	const hasFilters = Object.keys(entry.filters).length > 0;
	if (!hasFilters) return source;
	return { source, ...entry.filters };
}

/** `./pi-lockfile/git/<host>/<owner>/<repo>@<commit 12>/<path>`, always with forward slashes. */
export function storeSettingsSourceOf(source: GitSource, commit: string, path: string): string {
	return `./${STORE_DIR}/${source.host}/${worktreeNameOf(source, commit)}/${path}`;
}

function sameEntry(a: LockfileEntry, b: LockfileEntry): boolean {
	return (
		a.source.raw === b.source.raw &&
		a.path === b.path &&
		a.unpinned === b.unpinned &&
		JSON.stringify(a.filters) === JSON.stringify(b.filters) &&
		JSON.stringify([...a.allowBuilds].sort()) === JSON.stringify([...b.allowBuilds].sort())
	);
}

function describe(e: LockfileEntry): string {
	const extras: string[] = [];
	if (e.path !== undefined) extras.push(`path ${e.path}`);
	if (Object.keys(e.filters).length) extras.push(`filters ${JSON.stringify(e.filters)}`);
	if (e.allowBuilds.length) extras.push(`allowBuilds ${JSON.stringify(e.allowBuilds)}`);
	return extras.length ? `${e.source.raw} (${extras.join(", ")})` : e.source.raw;
}

export function isObject(v: unknown): v is Record<string, any> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isStringArray(v: unknown): v is string[] {
	return Array.isArray(v) && v.every((x) => typeof x === "string");
}
