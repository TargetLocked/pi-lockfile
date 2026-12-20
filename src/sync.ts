/**
 * Reconcile pi's installed packages with the subscribed lockfiles.
 *
 * 1. Load the client config and every lockfile (falling back to cached copies), merge them.
 * 2. For each locked repository, make sure its checkout is the pinned commit, clean, and has
 *    its dependencies (installed without lifecycle scripts). Changed checkouts are built in
 *    a staging directory and swapped in, so a failure never leaves a half-updated checkout.
 *    A whole repository is checked out where pi keeps git packages (`<agentDir>/git`). For
 *    packages listed by `path`, pi-lockfile keeps one bare clone per repository
 *    (`<agentDir>/pi-lockfile/repos`) and one worktree per pinned commit
 *    (`<agentDir>/pi-lockfile/git/<host>/<owner>/<repo>@<commit 12>`); packages pinned at
 *    the same commit share it, and pi gets each package as a local path into its worktree.
 * 3. Under pi's settings lock, rewrite `packages`: lockfile entries, our own entry, local paths.
 *    Every other npm or git entry is removed, and so is its checkout; so is every worktree
 *    and bare clone no entry uses any more.
 * 4. Link each package pi now loads from a managed checkout into `<agentDir>/node_modules`
 *    under its package name, so locked packages can import each other (see links.ts), and
 *    remove the links of packages that are gone.
 *
 * A package that fails to update keeps its current settings entry and checkout (keep the
 * last good state), and the rest of the sync, revocations included, still applies.
 */

import { existsSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { type ClientConfig, expandHome, loadConfig, loadLockfiles, type LoadLockfilesOptions, stateDirOf } from "./config.ts";
import {
	hasMissingDependencies,
	hasMissingSubdirDependencies,
	installDependencies,
	installSubdirDependencies,
	resolveNpmCommand,
	uninstallNpmPackage,
} from "./deps.ts";
import { addWorktree, commonDirOf, ensureBareRepo, ensureCommit, freshCheckout, headOf, isDirty, originOf, pruneWorktrees, remoteTip, replaceWorktree } from "./git.ts";
import { applyLinks, planLinks } from "./links.ts";
import { entryKeyOf, type LockfileEntry, mergeLockfiles, toSettingsEntry } from "./lockfile.ts";
import {
	planNpmCommand,
	planPackages,
	readJsonObject,
	type SettingsPackage,
	settingsPathOf,
	sourceOf,
	withFileLock,
	writeFileAtomic,
} from "./settings.ts";
import {
	checkoutPathOf,
	classifySettingsSource,
	cloneUrlOf,
	type GitSource,
	identityOf,
	insideRoot,
	isCommitSha,
	parseStorePath,
	REPOS_DIR,
	STORE_DIR,
	storeRepoPathOf,
	storeWorktreePathOf,
} from "./source.ts";

export interface SyncOptions extends LoadLockfilesOptions {
	agentDir: string;
	/** `host/path` of pi-lockfile's own package, so it is never removed. */
	selfIdentity?: string;
	/** Compute and report, change nothing. */
	dryRun?: boolean;
	/** Override where a source is cloned from (tests, mirrors). */
	cloneUrl?: (source: GitSource) => string;
	log?: (message: string) => void;
}

/** One outcome per repository checkout; `paths` lists the packages used from a monorepo. */
export type PackageOutcome = { identity: string; source: string; paths?: string[] } & (
	| { status: "verified"; commit: string }
	| { status: "updated"; commit: string; from?: string; built: string[] }
	| { status: "would-update"; commit: string; from?: string; reason: string }
	| { status: "failed"; error: string }
);

export interface SyncReport {
	configured: boolean;
	dryRun: boolean;
	lockfiles: { location: string; from: "fetched" | "cached"; fetchError?: string }[];
	packages: PackageOutcome[];
	removed: { source: string; kind: "git" | "npm" | "store" }[];
	keptLocal: string[];
	keptSelf?: string;
	npmCommand?: { from: unknown; to: string[] };
	/** Changes to the shared links in `<agentDir>/node_modules` (targets relative to the agent directory). */
	links: { linked: { name: string; target: string }[]; unlinked: { name: string; reason: string }[] };
	settingsChanged: boolean;
	warnings: string[];
}

export interface AppliedState {
	appliedAt: string;
	/** `path` is set for a package inside a monorepo; `identity` is always the repository. */
	packages: { identity: string; source: string; commit: string; path?: string }[];
}

/**
 * What gets checked out: a whole repository, or one commit of a monorepo with the
 * packages pinned at it. `commit` is filled in once the entries' ref is resolved.
 */
type Unit = { kind: "repo"; entry: LockfileEntry } | { kind: "worktree"; source: GitSource; commit?: string; entries: LockfileEntry[] };

/** Whole repositories as they are; `path` entries grouped by repository and ref. */
function unitsOf(entries: LockfileEntry[]): Unit[] {
	const units: Unit[] = [];
	const groups = new Map<string, Extract<Unit, { kind: "worktree" }>>();
	for (const entry of entries) {
		if (entry.path === undefined) {
			units.push({ kind: "repo", entry });
			continue;
		}
		const id = `${identityOf(entry.source)}@${entry.source.ref ?? ""}`;
		const group = groups.get(id);
		if (group) group.entries.push(entry);
		else {
			const unit = { kind: "worktree" as const, source: entry.source, entries: [entry] };
			groups.set(id, unit);
			units.push(unit);
		}
	}
	return units;
}

/**
 * Resolve each worktree unit's ref to a commit (branches: the remote tip, once per ref)
 * and merge units of one repository that land on the same commit. A unit whose ref
 * cannot be resolved keeps no commit and fails in ensureUnit.
 */
async function resolveUnits(units: Unit[], opts: SyncOptions): Promise<{ units: Unit[]; errors: Map<Unit, Error> }> {
	const errors = new Map<Unit, Error>();
	const out: Unit[] = [];
	const byCommit = new Map<string, Extract<Unit, { kind: "worktree" }>>();
	for (const unit of units) {
		if (unit.kind === "repo") {
			out.push(unit);
			continue;
		}
		try {
			const url = opts.cloneUrl ? opts.cloneUrl(unit.source) : cloneUrlOf(unit.source);
			unit.commit = isCommitSha(unit.source.ref) ? unit.source.ref! : await remoteTip(url, unit.source.ref);
		} catch (err) {
			errors.set(unit, err as Error);
			out.push(unit);
			continue;
		}
		const key = `${identityOf(unit.source)}@${unit.commit}`;
		const same = byCommit.get(key);
		if (same) same.entries.push(...unit.entries);
		else {
			byCommit.set(key, unit);
			out.push(unit);
		}
	}
	return { units: out, errors };
}

export async function sync(opts: SyncOptions): Promise<SyncReport> {
	const { agentDir } = opts;
	const log = opts.log ?? (() => {});
	const report: SyncReport = {
		configured: false,
		dryRun: Boolean(opts.dryRun),
		lockfiles: [],
		packages: [],
		removed: [],
		keptLocal: [],
		links: { linked: [], unlinked: [] },
		settingsChanged: false,
		warnings: [],
	};

	const config = loadConfig(agentDir);
	if (!config) return report;
	report.configured = true;

	// Any error up to here (unreadable lockfile with no cache, invalid lockfile,
	// conflicting lockfiles) throws: the caller keeps the current state and reports it.
	const loaded = await loadLockfiles(agentDir, config, opts);
	report.lockfiles = loaded.map((l) => ({ location: l.lockfile.origin, from: l.from, fetchError: l.fetchError }));
	for (const l of loaded) {
		if (l.from === "cached") report.warnings.push(`${l.lockfile.origin}: using the cached copy (${l.fetchError})`);
	}
	const entries = mergeLockfiles(loaded.map((l) => l.lockfile));

	const stateDir = stateDirOf(agentDir);
	// Serialize syncs from concurrent pi sessions; one sync can take minutes.
	return await withFileLock(join(stateDir, "sync"), () => apply(config, entries, report, opts, log), 15 * 60_000);
}

async function apply(config: ClientConfig, entries: LockfileEntry[], report: SyncReport, opts: SyncOptions, log: (m: string) => void): Promise<SyncReport> {
	const { agentDir } = opts;
	const settingsPath = settingsPathOf(agentDir);
	const before = readJsonObject(settingsPath);
	const npm = resolveNpmCommand(before.npmCommand);
	const currentPackages: SettingsPackage[] = Array.isArray(before.packages) ? before.packages : [];
	const currentById = new Map<string, SettingsPackage>();
	for (const pkg of currentPackages) {
		const src = sourceOf(pkg);
		if (!src) continue;
		const kind = classifySettingsSource(src);
		if (kind.kind === "git") currentById.set(kind.identity, pkg);
	}

	const desired: { identity: string; entry: SettingsPackage }[] = [];
	const state: AppliedState = { appliedAt: new Date().toISOString(), packages: [] };
	const { units, errors: resolveErrors } = await resolveUnits(unitsOf(entries), opts);
	const store = storeOf(agentDir);

	for (const unit of units) {
		const source = unit.kind === "repo" ? unit.entry.source : unit.source;
		const identity = identityOf(source);
		const members = unit.kind === "repo" ? [unit.entry] : unit.entries;
		const paths = unit.kind === "worktree" ? unit.entries.map((e) => e.path!) : undefined;
		try {
			const resolveError = resolveErrors.get(unit);
			if (resolveError) throw resolveError;
			const outcome = await ensureUnit(unit, npm, opts, log);
			report.packages.push(outcome);
			if (outcome.status !== "failed") {
				for (const e of members) {
					desired.push({ identity: entryKeyOf(e), entry: toSettingsEntry(e, outcome.commit) });
					state.packages.push({ identity, source: e.source.raw, commit: outcome.commit, ...(e.path !== undefined ? { path: e.path } : {}) });
				}
			}
		} catch (err) {
			const error = (err as Error).message;
			report.packages.push({ identity, source: source.raw, ...(paths ? { paths } : {}), status: "failed", error });
			// Keep the last good state: whatever settings had for these packages stays.
			const keys = new Set(members.map(entryKeyOf));
			const keep =
				unit.kind === "repo"
					? [currentById.get(identity)].filter((p): p is SettingsPackage => p !== undefined).map((entry) => ({ identity, entry }))
					: currentPackages.flatMap((entry) => {
							const key = store.keyOf(sourceOf(entry) ?? "");
							return key !== undefined && keys.has(key) ? [{ identity: key, entry }] : [];
						});
			if (keep.length > 0) {
				desired.push(...keep);
				report.warnings.push(`${identity}: update failed, keeping ${keep.map((k) => sourceOf(k.entry)).join(", ")}: ${error}`);
			} else {
				report.warnings.push(`${identity}: install failed, not added: ${error}`);
			}
		}
	}

	if (opts.selfIdentity && !entries.some((e) => identityOf(e.source) === opts.selfIdentity)) {
		report.warnings.push(`no lockfile mentions pi-lockfile itself (${opts.selfIdentity}); keeping its current entry`);
	}

	let removed: ReturnType<typeof planPackages>["removed"] = [];
	let finalPackages: SettingsPackage[] = [];
	await withFileLock(settingsPath, () => {
		// Re-read under the lock: pi may have written since we started.
		const current = readJsonObject(settingsPath);
		const plan = planPackages(Array.isArray(current.packages) ? current.packages : [], desired, opts.selfIdentity, store.keyOf);
		removed = plan.removed;
		finalPackages = plan.next;
		report.removed = plan.removed.map((r) => ({ source: r.source, kind: r.kind }));
		report.keptLocal = plan.keptLocal;
		report.keptSelf = plan.keptSelf;

		const next: Record<string, unknown> = { ...current, packages: plan.next };
		if (config.guardNativeInstalls) {
			const npmPlan = planNpmCommand(current.npmCommand);
			if (npmPlan.warning) report.warnings.push(npmPlan.warning);
			if (npmPlan.next) {
				next.npmCommand = npmPlan.next;
				report.npmCommand = { from: current.npmCommand, to: npmPlan.next };
			}
		}
		report.settingsChanged = JSON.stringify(next) !== JSON.stringify(current);
		if (report.settingsChanged && !opts.dryRun) {
			writeFileAtomic(settingsPath, `${JSON.stringify(next, null, 2)}\n`);
		}
	});

	// Directories pi loads locked packages from: git checkouts and worktree paths, not the
	// user's own local paths. Planned now, so a dry run reports it; applied after removals.
	const linkPlan = planLinks(agentDir, packageDirsOf(agentDir, finalPackages, store));
	report.warnings.push(...linkPlan.warnings);
	report.links = {
		linked: linkPlan.link.map((l) => ({ name: l.name, target: relative(agentDir, l.target).split(sep).join("/") })),
		unlinked: linkPlan.unlink,
	};

	if (opts.dryRun) return report;

	// Settings no longer reference these, so pi will not load them; now remove the files.
	for (const r of removed) {
		try {
			if (r.kind === "git") {
				const [host, ...rest] = r.identity.split("/");
				const gitRoot = join(agentDir, "git");
				const dir = insideRoot(gitRoot, host!, ...rest);
				rmSync(dir, { recursive: true, force: true });
				pruneEmptyParents(dir, gitRoot);
			} else if (r.kind === "npm") {
				await uninstallNpmPackage(agentDir, r.identity, npm);
			}
			// "store" entries: their checkout goes below, once no entry uses it.
			log(`removed ${r.source}`);
		} catch (err) {
			report.warnings.push(`${r.source}: removed from settings, but its files could not be deleted: ${(err as Error).message}`);
		}
	}
	// Worktrees no settings entry points into (an earlier pin, a dropped package, a 0.2
	// checkout, leftovers of an interrupted update), then bare clones no worktree uses.
	// A package whose update failed still points at its old worktree, so that one stays.
	const inUse = new Set(finalPackages.flatMap((p) => store.worktreeOf(sourceOf(p) ?? "") ?? []));
	for (const dir of store.unusedWorktrees(inUse)) {
		try {
			rmSync(dir, { recursive: true, force: true });
			pruneEmptyParents(dir, store.root);
			log(`removed checkout ${relative(agentDir, dir)}`);
		} catch (err) {
			report.warnings.push(`${dir}: could not be deleted: ${(err as Error).message}`);
		}
	}
	for (const { bare, used } of store.bareRepos(inUse)) {
		try {
			if (used) await pruneWorktrees(bare);
			else {
				rmSync(bare, { recursive: true, force: true });
				pruneEmptyParents(bare, store.reposRoot);
				log(`removed ${relative(agentDir, bare)}`);
			}
		} catch (err) {
			report.warnings.push(`${bare}: could not be cleaned up: ${(err as Error).message}`);
		}
	}

	report.warnings.push(...applyLinks(agentDir, linkPlan));
	for (const l of report.links.linked) log(`linked ${l.name} -> ${l.target}`);
	for (const l of report.links.unlinked) log(`unlinked ${l.name} (${l.reason})`);

	writeFileAtomic(join(stateDirOf(agentDir), "state.json"), `${JSON.stringify(state, null, 2)}\n`);
	return report;
}

/** The directory each settings entry from a lockfile loads: pi's git checkout, or a path into a worktree. */
function packageDirsOf(agentDir: string, packages: SettingsPackage[], store: ReturnType<typeof storeOf>): string[] {
	const dirs: string[] = [];
	for (const pkg of packages) {
		const src = sourceOf(pkg);
		if (!src) continue;
		const kind = classifySettingsSource(src);
		try {
			if (kind.kind === "git") {
				const [host, ...rest] = kind.identity.split("/");
				dirs.push(insideRoot(join(agentDir, "git"), host!, ...rest));
			} else if (store.worktreeOf(src) !== undefined) {
				dirs.push(resolve(agentDir, expandHome(src.trim())));
			}
		} catch {
			// A path outside its root is not ours to link.
		}
	}
	return dirs;
}

async function ensureUnit(unit: Unit, npm: ReturnType<typeof resolveNpmCommand>, opts: SyncOptions, log: (m: string) => void): Promise<PackageOutcome> {
	if (unit.kind === "repo") {
		const { entry } = unit;
		return ensureCheckout({
			source: entry.source,
			dir: checkoutPathOf(opts.agentDir, entry.source),
			missingDependencies: (dir) => hasMissingDependencies(dir),
			install: async (dir) => (await installDependencies(dir, npm, entry.allowBuilds)).built,
			opts,
			log,
		});
	}
	return ensureWorktree(unit, npm, opts, log);
}

/** One commit of a monorepo: a worktree of the repository's bare clone, with its packages' dependencies. */
async function ensureWorktree(
	unit: Extract<Unit, { kind: "worktree" }>,
	npm: ReturnType<typeof resolveNpmCommand>,
	opts: SyncOptions,
	log: (m: string) => void,
): Promise<PackageOutcome> {
	const { source } = unit;
	const commit = unit.commit!;
	const identity = identityOf(source);
	const paths = unit.entries.map((e) => e.path!);
	const allowBuilds = [...new Set(unit.entries.flatMap((e) => e.allowBuilds))];
	const base = { identity, source: source.raw, paths };
	const url = opts.cloneUrl ? opts.cloneUrl(source) : cloneUrlOf(source);
	const bare = storeRepoPathOf(opts.agentDir, source);
	const dir = storeWorktreePathOf(opts.agentDir, source, commit);
	const install = async (at: string) => {
		for (const p of paths) {
			const pkgDir = join(at, ...p.split("/"));
			if (!existsSync(pkgDir) || !statSync(pkgDir).isDirectory()) throw new Error(`${p} is not a directory at ${commit.slice(0, 12)}`);
		}
		return (await installSubdirDependencies(at, paths, npm, allowBuilds)).built;
	};

	const head = await headOf(dir);
	let reason: string | undefined;
	if (!existsSync(dir)) reason = "not installed";
	else if (head === undefined) reason = "not a git checkout";
	else if (head !== commit) reason = `at ${head.slice(0, 12)}`;
	else if (!existsSync(bare) || (await commonDirOf(dir)) !== realpathSync(bare)) reason = "not a worktree of its repository";
	else if ((await originOf(bare)) !== url) reason = "origin differs";
	else if (await isDirty(dir)) reason = "tracked files modified";

	if (reason === undefined) {
		if (hasMissingSubdirDependencies(dir, paths)) {
			if (opts.dryRun) return { ...base, status: "would-update", commit, reason: "dependencies missing" };
			await install(dir);
		}
		return { ...base, status: "verified", commit };
	}
	if (opts.dryRun) return { ...base, status: "would-update", commit, reason };

	log(`${identity} [${paths.join(", ")}]: ${reason}, installing ${commit.slice(0, 12)}`);
	const staging = `${dir}.lockfile-staging`;
	rmSync(staging, { recursive: true, force: true });
	try {
		await ensureBareRepo(bare, url, commit);
		await pruneWorktrees(bare);
		await ensureCommit(bare, url, commit);
		await addWorktree(bare, staging, commit);
		const built = await install(staging);
		await replaceWorktree(bare, staging, dir);
		await pruneWorktrees(bare);
		return { ...base, status: "updated", commit, built };
	} catch (err) {
		rmSync(staging, { recursive: true, force: true });
		if (existsSync(bare)) await pruneWorktrees(bare).catch(() => {});
		throw err;
	}
}

interface CheckoutTarget {
	source: GitSource;
	paths?: string[];
	dir: string;
	missingDependencies: (dir: string) => boolean;
	/** Install dependencies into a checkout; returns the dependencies whose scripts ran. */
	install: (dir: string) => Promise<string[]>;
	opts: SyncOptions;
	log: (m: string) => void;
}

async function ensureCheckout({ source, paths, dir, missingDependencies, install, opts, log }: CheckoutTarget): Promise<PackageOutcome> {
	const identity = identityOf(source);
	const base = { identity, source: source.raw, ...(paths ? { paths } : {}) };
	const url = opts.cloneUrl ? opts.cloneUrl(source) : cloneUrlOf(source);
	const target = isCommitSha(source.ref) ? source.ref! : await remoteTip(url, source.ref);

	const head = await headOf(dir);
	let reason: string | undefined;
	if (!existsSync(dir)) reason = "not installed";
	else if (head === undefined) reason = "not a git checkout";
	else if (head !== target) reason = `at ${head.slice(0, 12)}`;
	else if ((await originOf(dir)) !== url) reason = "origin differs";
	else if (await isDirty(dir)) reason = "tracked files modified";

	if (reason === undefined) {
		if (missingDependencies(dir)) {
			if (opts.dryRun) return { ...base, status: "would-update", commit: target, from: head, reason: "dependencies missing" };
			await install(dir);
		}
		return { ...base, status: "verified", commit: target };
	}
	if (opts.dryRun) return { ...base, status: "would-update", commit: target, from: head, reason };

	log(`${identity}: ${reason}, installing ${target.slice(0, 12)}`);
	const staging = `${dir}.lockfile-staging`;
	const old = `${dir}.lockfile-old`;
	rmSync(staging, { recursive: true, force: true });
	rmSync(old, { recursive: true, force: true });
	try {
		await freshCheckout(staging, url, target);
		const built = await install(staging);
		if (existsSync(dir)) renameSync(dir, old);
		renameSync(staging, dir);
		rmSync(old, { recursive: true, force: true });
		return { ...base, status: "updated", commit: target, from: head, built };
	} catch (err) {
		rmSync(staging, { recursive: true, force: true });
		if (!existsSync(dir) && existsSync(old)) renameSync(old, dir);
		throw err;
	}
}

/**
 * pi-lockfile's own worktrees and bare clones. `keyOf` tells which settings entries point
 * into the store (and at which package); everything else is not ours to manage.
 */
function storeOf(agentDir: string) {
	const root = resolve(agentDir, ...STORE_DIR.split("/"));
	const reposRoot = resolve(agentDir, ...REPOS_DIR.split("/"));
	const relOf = (source: string): string | undefined => {
		if (!source || classifySettingsSource(source).kind !== "local") return undefined;
		const abs = resolve(agentDir, expandHome(source.trim()));
		return abs.startsWith(root + sep) ? relative(root, abs).split(sep).join("/") : undefined;
	};
	const findGitDirs = (start: string, isHit: (dir: string, name: string) => boolean): string[] => {
		const found: string[] = [];
		const walk = (dir: string, depth: number) => {
			if (!existsSync(dir) || depth > 8) return;
			for (const name of readdirSync(dir)) {
				const child = join(dir, name);
				if (!statSync(child).isDirectory()) continue;
				if (isHit(child, name)) found.push(child);
				else walk(child, depth + 1);
			}
		};
		walk(start, 0);
		return found;
	};
	return {
		root,
		reposRoot,
		/** `<identity>//<path>` for an entry into a worktree, `store:<rel>` for any other store path, undefined outside the store. */
		keyOf(source: string): string | undefined {
			const rel = relOf(source);
			if (rel === undefined) return undefined;
			const parsed = parseStorePath(rel);
			return parsed ? `${parsed.identity}//${parsed.path}` : `store:${rel}`;
		},
		/** The worktree directory a settings entry points into, if any. */
		worktreeOf(source: string): string | undefined {
			const rel = relOf(source);
			const parsed = rel === undefined ? undefined : parseStorePath(rel);
			return parsed ? join(root, ...`${parsed.identity}@${parsed.commit12}`.split("/")) : undefined;
		},
		/** Checkouts under the store that `inUse` does not name: earlier pins, 0.2 checkouts, staging leftovers. */
		unusedWorktrees(inUse: Set<string>): string[] {
			return findGitDirs(root, (dir) => existsSync(join(dir, ".git"))).filter((d) => !inUse.has(d));
		},
		/** Every bare clone, and whether a worktree in use belongs to it. */
		bareRepos(inUse: Set<string>): { bare: string; used: boolean }[] {
			const usedIds = new Set([...inUse].map((d) => relative(root, d).split(sep).join("/").replace(/@[0-9a-f]{12}$/, "")));
			return findGitDirs(reposRoot, (_dir, name) => name.endsWith(".git")).map((bare) => ({
				bare,
				used: usedIds.has(relative(reposRoot, bare).split(sep).join("/").replace(/\.git$/, "")),
			}));
		},
	};
}

/** Remove directories left empty between `dir` and `root`, as pi does after a removal. */
function pruneEmptyParents(dir: string, root: string): void {
	const stop = resolve(root);
	for (let p = dirname(resolve(dir)); p !== stop && p.startsWith(stop); p = dirname(p)) {
		if (readdirSync(p).length > 0) return;
		rmdirSync(p);
	}
}

export function readState(agentDir: string): AppliedState | undefined {
	const path = join(stateDirOf(agentDir), "state.json");
	if (!existsSync(path)) return undefined;
	try {
		return JSON.parse(readFileSync(path, "utf-8"));
	} catch {
		return undefined;
	}
}

function name(p: PackageOutcome): string {
	return p.paths ? `${p.identity} [${p.paths.join(", ")}]` : p.identity;
}

export function formatReport(r: SyncReport): string[] {
	if (!r.configured) return ["pi-lockfile: no pi-lockfile.json, nothing enforced"];
	const lines: string[] = [];
	for (const p of r.packages) {
		switch (p.status) {
			case "verified":
				lines.push(`ok       ${name(p)} @ ${p.commit.slice(0, 12)}`);
				break;
			case "updated":
				lines.push(`updated  ${name(p)} ${p.from ? p.from.slice(0, 12) : "(new)"} -> ${p.commit.slice(0, 12)}${p.built.length ? ` (built ${p.built.join(", ")})` : ""}`);
				break;
			case "would-update":
				lines.push(`pending  ${name(p)} -> ${p.commit.slice(0, 12)} (${p.reason})`);
				break;
			case "failed":
				lines.push(`FAILED   ${name(p)}: ${p.error}`);
				break;
		}
	}
	for (const x of r.removed) lines.push(`${r.dryRun ? "remove " : "removed"}  ${x.source}`);
	for (const x of r.keptLocal) lines.push(`local    ${x}`);
	if (r.keptSelf) lines.push(`self     ${r.keptSelf} (not in any lockfile)`);
	for (const l of r.links.linked) lines.push(`${r.dryRun ? "link   " : "linked "}  ${l.name} -> ${l.target}`);
	for (const l of r.links.unlinked) lines.push(`${r.dryRun ? "unlink " : "unlinked"} ${l.name} (${l.reason})`);
	if (r.npmCommand) lines.push(`npmCommand ${JSON.stringify(r.npmCommand.from ?? null)} -> ${JSON.stringify(r.npmCommand.to)}`);
	for (const w of r.warnings) lines.push(`warning: ${w}`);
	return lines;
}

/** Whether a reload is needed for the running pi to match what is on disk. */
export function needsReload(r: SyncReport): boolean {
	return r.settingsChanged || r.packages.some((p) => p.status === "updated") || r.removed.length > 0 || hasLinkChanges(r);
}

export function hasLinkChanges(r: SyncReport): boolean {
	return r.links.linked.length > 0 || r.links.unlinked.length > 0;
}
