/**
 * Reconcile pi's installed packages with the subscribed lockfiles.
 *
 * 1. Load the client config and every lockfile (falling back to cached copies), merge them.
 * 2. For each locked repository, make sure its checkout is the pinned commit, clean, and has
 *    its dependencies (installed without lifecycle scripts). Changed checkouts are built in
 *    a staging directory and swapped in, so a failure never leaves a half-updated checkout.
 *    A whole repository is checked out where pi keeps git packages (`<agentDir>/git`); a
 *    monorepo whose packages are listed by `path` is checked out once in pi-lockfile's own
 *    store (`<agentDir>/pi-lockfile/git`), and pi gets each package as a local path into it.
 * 3. Under pi's settings lock, rewrite `packages`: lockfile entries, our own entry, local paths.
 *    Every other npm or git entry is removed, and so is its checkout; so is every store
 *    checkout no lockfile names any more.
 *
 * A package that fails to update keeps its current settings entry and checkout (keep the
 * last good state), and the rest of the sync, revocations included, still applies.
 */

import { existsSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync } from "node:fs";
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
import { freshCheckout, headOf, isDirty, originOf, remoteTip } from "./git.ts";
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
	STORE_DIR,
	storeCheckoutPathOf,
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
	settingsChanged: boolean;
	warnings: string[];
}

export interface AppliedState {
	appliedAt: string;
	/** `path` is set for a package inside a monorepo; `identity` is always the repository. */
	packages: { identity: string; source: string; commit: string; path?: string }[];
}

/** What gets checked out: a whole repository, or one monorepo with the packages used from it. */
type Unit = { kind: "repo"; entry: LockfileEntry } | { kind: "paths"; source: GitSource; entries: LockfileEntry[] };

function unitsOf(entries: LockfileEntry[]): Unit[] {
	const units: Unit[] = [];
	const groups = new Map<string, Extract<Unit, { kind: "paths" }>>();
	for (const entry of entries) {
		if (entry.path === undefined) {
			units.push({ kind: "repo", entry });
			continue;
		}
		const id = identityOf(entry.source);
		const group = groups.get(id);
		if (group) group.entries.push(entry);
		else {
			const unit = { kind: "paths" as const, source: entry.source, entries: [entry] };
			groups.set(id, unit);
			units.push(unit);
		}
	}
	return units;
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
	const units = unitsOf(entries);
	const store = storeOf(agentDir, units);

	for (const unit of units) {
		const source = unit.kind === "repo" ? unit.entry.source : unit.source;
		const identity = identityOf(source);
		const members = unit.kind === "repo" ? [unit.entry] : unit.entries;
		const paths = unit.kind === "paths" ? unit.entries.map((e) => e.path!) : undefined;
		try {
			const outcome = await ensureUnit(unit, npm, opts, log);
			report.packages.push(outcome);
			if (outcome.status !== "failed") {
				for (const e of members) {
					desired.push({ identity: entryKeyOf(e), entry: toSettingsEntry(e) });
					state.packages.push({ identity, source: e.source.raw, commit: outcome.commit, ...(e.path !== undefined ? { path: e.path } : {}) });
				}
			}
		} catch (err) {
			const error = (err as Error).message;
			report.packages.push({ identity, source: source.raw, ...(paths ? { paths } : {}), status: "failed", error });
			// Keep the last good state: whatever settings had for this repository stays.
			const keep =
				unit.kind === "repo"
					? [currentById.get(identity)].filter((p): p is SettingsPackage => p !== undefined).map((entry) => ({ identity, entry }))
					: currentPackages.flatMap((entry) => {
							const key = store.keyOf(sourceOf(entry) ?? "");
							return key?.startsWith(`${identity}//`) ? [{ identity: key, entry }] : [];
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
	await withFileLock(settingsPath, () => {
		// Re-read under the lock: pi may have written since we started.
		const current = readJsonObject(settingsPath);
		const plan = planPackages(Array.isArray(current.packages) ? current.packages : [], desired, opts.selfIdentity, store.keyOf);
		removed = plan.removed;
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
	// Store checkouts of repositories no lockfile names any more (and leftovers of an
	// interrupted update). A repository whose update failed is still named, so it stays.
	for (const dir of store.unusedCheckouts()) {
		try {
			rmSync(dir, { recursive: true, force: true });
			pruneEmptyParents(dir, store.root);
			log(`removed checkout ${relative(agentDir, dir)}`);
		} catch (err) {
			report.warnings.push(`${dir}: could not be deleted: ${(err as Error).message}`);
		}
	}

	writeFileAtomic(join(stateDirOf(agentDir), "state.json"), `${JSON.stringify(state, null, 2)}\n`);
	return report;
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
	const paths = unit.entries.map((e) => e.path!);
	const allowBuilds = [...new Set(unit.entries.flatMap((e) => e.allowBuilds))];
	return ensureCheckout({
		source: unit.source,
		paths,
		dir: storeCheckoutPathOf(opts.agentDir, unit.source),
		missingDependencies: (dir) => hasMissingSubdirDependencies(dir, paths),
		install: async (dir) => {
			for (const p of paths) {
				const pkgDir = join(dir, ...p.split("/"));
				if (!existsSync(pkgDir) || !statSync(pkgDir).isDirectory()) throw new Error(`${p} is not a directory at this commit`);
			}
			return (await installSubdirDependencies(dir, paths, npm, allowBuilds)).built;
		},
		opts,
		log,
	});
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
 * pi-lockfile's own checkouts of monorepos. `keyOf` tells which settings entries point
 * into the store (and at which package); everything else is not ours to manage.
 */
function storeOf(agentDir: string, units: Unit[]) {
	const root = resolve(agentDir, ...STORE_DIR.split("/"));
	const repos = units.flatMap((u) => (u.kind === "paths" ? [{ identity: identityOf(u.source), dir: storeCheckoutPathOf(agentDir, u.source) }] : []));
	return {
		root,
		/** `<identity>//<path>` for an entry into a known checkout, `store:<rel>` for any other store path, undefined outside the store. */
		keyOf(source: string): string | undefined {
			if (!source || classifySettingsSource(source).kind !== "local") return undefined;
			const abs = resolve(agentDir, expandHome(source.trim()));
			if (!abs.startsWith(root + sep)) return undefined;
			for (const r of repos) {
				if (abs.startsWith(r.dir + sep)) return `${r.identity}//${relative(r.dir, abs).split(sep).join("/")}`;
			}
			return `store:${relative(root, abs).split(sep).join("/")}`;
		},
		/** Checkouts in the store that no unit uses, including staging leftovers. */
		unusedCheckouts(): string[] {
			const keep = new Set(repos.map((r) => r.dir));
			const found: string[] = [];
			const walk = (dir: string, depth: number) => {
				if (!existsSync(dir) || depth > 8) return;
				if (existsSync(join(dir, ".git"))) {
					if (!keep.has(dir)) found.push(dir);
					return;
				}
				for (const name of readdirSync(dir)) {
					const child = join(dir, name);
					if (statSync(child).isDirectory()) walk(child, depth + 1);
				}
			};
			walk(root, 0);
			return found;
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
	if (r.npmCommand) lines.push(`npmCommand ${JSON.stringify(r.npmCommand.from ?? null)} -> ${JSON.stringify(r.npmCommand.to)}`);
	for (const w of r.warnings) lines.push(`warning: ${w}`);
	return lines;
}

/** Whether a reload is needed for the running pi to match what is on disk. */
export function needsReload(r: SyncReport): boolean {
	return r.settingsChanged || r.packages.some((p) => p.status === "updated") || r.removed.length > 0;
}
