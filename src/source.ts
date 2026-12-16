/**
 * Git package sources in the one canonical form pi-lockfile accepts:
 *
 *   git:<host>/<owner>/<repo>[@<ref>]
 *
 * pi accepts many more spellings (scp-like, https URLs, hosted shorthands). Lockfiles are
 * restricted to this one so that the identity and checkout path computed here always
 * match what pi computes for the same string: pi keys git packages by `host/path` and
 * checks them out under `<agentDir>/git/<host>/<path>`.
 */

import { isAbsolute, join, resolve, sep } from "node:path";

export interface GitSource {
	/** The source string as written, for example `git:github.com/acme/pi-tools@3f9c…`. */
	raw: string;
	host: string;
	/** `owner/repo`, possibly with more segments on hosts that nest groups. */
	path: string;
	ref?: string;
}

const HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:[0-9]{1,5})?$/i;
const SEGMENT_RE = /^[A-Za-z0-9_.-]+$/;
const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

export function isCommitSha(ref: string | undefined): boolean {
	return ref !== undefined && SHA_RE.test(ref);
}

/** Parse a canonical git source. Returns an error string for anything else. */
export function parseGitSource(raw: string): GitSource | string {
	if (typeof raw !== "string") return "source must be a string";
	if (raw !== raw.trim()) return `source has surrounding whitespace: ${JSON.stringify(raw)}`;
	if (!raw.startsWith("git:")) return `only git: sources are supported (got ${raw})`;
	const body = raw.slice(4);
	if (body.includes("://") || body.startsWith("git@")) {
		return `use the canonical form git:<host>/<owner>/<repo>@<sha>, not a URL (got ${raw})`;
	}
	const at = body.indexOf("@");
	const location = at < 0 ? body : body.slice(0, at);
	const ref = at < 0 ? undefined : body.slice(at + 1);
	const slash = location.indexOf("/");
	if (slash < 0) return `missing repository path in ${raw}`;
	const host = location.slice(0, slash).toLowerCase();
	const path = location.slice(slash + 1);
	if (!HOST_RE.test(host)) return `invalid host "${host}" in ${raw}`;
	const segments = path.split("/");
	if (segments.length < 2) return `repository path must be <owner>/<repo> in ${raw}`;
	for (const segment of segments) {
		if (!SEGMENT_RE.test(segment) || segment === "." || segment === "..") {
			return `invalid path segment "${segment}" in ${raw}`;
		}
	}
	if (path.endsWith(".git")) return `drop the .git suffix in ${raw}`;
	if (ref !== undefined) {
		if (ref === "") return `empty ref in ${raw}`;
		if (!REF_RE.test(ref) || ref.includes("..") || ref.endsWith("/") || ref.endsWith(".lock")) {
			return `invalid ref "${ref}" in ${raw}`;
		}
	}
	return { raw, host, path, ref };
}

/** The identity pi uses to tell two settings entries apart: same repository, any ref. */
export function identityOf(source: GitSource): string {
	return `${source.host}/${source.path}`;
}

/** The URL pi clones from for a `git:` shorthand source. */
export function cloneUrlOf(source: GitSource): string {
	return `https://${source.host}/${source.path}`;
}

/** Where pi keeps the checkout of a user-scope git package. */
export function checkoutPathOf(agentDir: string, source: GitSource): string {
	const root = resolve(agentDir, "git");
	const target = resolve(root, source.host, ...source.path.split("/"));
	if (!target.startsWith(root + sep)) {
		throw new Error(`refusing a checkout path outside ${root}: ${target}`);
	}
	return target;
}

/** pi-lockfile's worktrees of monorepos, relative to the agent directory. */
export const STORE_DIR = "pi-lockfile/git";
/** The bare clones those worktrees share, relative to the agent directory. */
export const REPOS_DIR = "pi-lockfile/repos";

/**
 * The bare clone that holds a monorepo's objects for all its worktrees. Separate from
 * pi's `<agentDir>/git`, which pi treats as its own.
 */
export function storeRepoPathOf(agentDir: string, source: GitSource): string {
	const segments = source.path.split("/");
	segments[segments.length - 1] += ".git";
	return insideRoot(join(agentDir, ...REPOS_DIR.split("/")), source.host, ...segments);
}

/** `<owner>/<repo>@<commit 12>`: one worktree per pinned commit of a monorepo. */
export function worktreeNameOf(source: GitSource, commit: string): string {
	return `${source.path}@${commit.slice(0, 12)}`;
}

export function storeWorktreePathOf(agentDir: string, source: GitSource, commit: string): string {
	return insideRoot(join(agentDir, ...STORE_DIR.split("/")), source.host, ...worktreeNameOf(source, commit).split("/"));
}

/**
 * Read a store settings path back: `<host>/<owner>/<repo>@<commit 12>/<path>` relative
 * to the store, into the repository identity, the commit prefix and the package path.
 */
export function parseStorePath(rel: string): { identity: string; commit12: string; path: string } | undefined {
	const segments = rel.split("/");
	const at = segments.findIndex((s, i) => i >= 2 && /^[A-Za-z0-9_.-]+@[0-9a-f]{12}$/.test(s));
	if (at < 0 || at === segments.length - 1) return undefined;
	const [repo, commit12] = segments[at]!.split("@") as [string, string];
	return { identity: [...segments.slice(0, at), repo].join("/"), commit12, path: segments.slice(at + 1).join("/") };
}

/**
 * A package directory inside a repository: relative, forward slashes, no `.` or `..`
 * segments, no leading or trailing slash. Returns an error string for anything else.
 */
export function parseSubdir(raw: unknown): { path: string } | string {
	if (typeof raw !== "string" || raw === "") return `"path" must be a non-empty string`;
	if (raw.startsWith("/") || raw.endsWith("/") || raw.includes("\\") || raw.includes("//")) {
		return `"path" must be relative, with single forward slashes and no trailing slash (got ${JSON.stringify(raw)})`;
	}
	for (const segment of raw.split("/")) {
		if (!SEGMENT_RE.test(segment) || segment === "." || segment === ".." || segment === ".git") {
			return `invalid segment "${segment}" in "path" ${JSON.stringify(raw)}`;
		}
	}
	return { path: raw };
}

export function withRef(source: GitSource, ref: string | undefined): string {
	return ref ? `git:${source.host}/${source.path}@${ref}` : `git:${source.host}/${source.path}`;
}

/**
 * Classify an entry from pi's own settings `packages` array, which can hold any form pi
 * accepts. Only the distinction pi-lockfile acts on is made: local paths are kept,
 * npm sources are removed, and anything git-like is matched by identity.
 */
export type SettingsSourceKind =
	| { kind: "local" }
	| { kind: "npm"; name: string }
	| { kind: "git"; identity: string; ref?: string }
	| { kind: "unknown" };

export function classifySettingsSource(source: string): SettingsSourceKind {
	const s = source.trim();
	if (s.startsWith("npm:")) {
		const spec = s.slice(4).trim();
		const versionAt = spec.startsWith("@") ? spec.indexOf("@", 1) : spec.indexOf("@");
		return { kind: "npm", name: versionAt > 0 ? spec.slice(0, versionAt) : spec };
	}
	if (isLocalPathLike(s)) return { kind: "local" };
	const parsed = parseAnyGitSource(s);
	if (parsed) return { kind: "git", identity: `${parsed.host}/${parsed.path}`, ref: parsed.ref };
	// pi treats an unparseable source as a local path.
	return { kind: "local" };
}

function isLocalPathLike(s: string): boolean {
	return (
		s.startsWith(".") ||
		s.startsWith("/") ||
		s.startsWith("~") ||
		isAbsolute(s) ||
		/^[A-Za-z]:[\\/]/.test(s) ||
		s.startsWith("file:")
	);
}

/** Lenient parser for git forms other tools may have written to settings. */
function parseAnyGitSource(s: string): { host: string; path: string; ref?: string } | undefined {
	const body = s.startsWith("git:") ? s.slice(4).trim() : s;
	if (!s.startsWith("git:") && !/^(https?|ssh|git):\/\//i.test(body)) return undefined;
	let host: string;
	let rest: string;
	const scp = body.match(/^git@([^:]+):(.+)$/);
	if (scp) {
		host = scp[1]!;
		rest = scp[2]!;
	} else if (/^[a-z]+:\/\//i.test(body)) {
		try {
			const url = new URL(body);
			host = url.hostname;
			rest = url.pathname.replace(/^\/+/, "");
		} catch {
			return undefined;
		}
	} else {
		const slash = body.indexOf("/");
		if (slash < 0) return undefined;
		host = body.slice(0, slash);
		rest = body.slice(slash + 1);
	}
	const at = rest.indexOf("@");
	const path = (at < 0 ? rest : rest.slice(0, at)).replace(/\.git$/, "").replace(/\/+$/, "");
	const ref = at < 0 ? undefined : rest.slice(at + 1) || undefined;
	if (!host || path.split("/").length < 2) return undefined;
	return { host: host.toLowerCase(), path, ref };
}

/** Resolve `p` relative to `base` and require it to stay inside `root`. */
export function insideRoot(root: string, ...parts: string[]): string {
	const r = resolve(root);
	const target = resolve(r, ...parts);
	if (target !== r && !target.startsWith(r + sep)) {
		throw new Error(`refusing a path outside ${r}: ${target}`);
	}
	return target;
}

export function npmInstallPathOf(agentDir: string, name: string): string {
	return insideRoot(join(agentDir, "npm", "node_modules"), ...name.split("/"));
}
