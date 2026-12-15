/**
 * Reconcile pi's installed packages with the subscribed lockfiles.
 *
 * 1. Load the client config and every lockfile (falling back to cached copies), merge them.
 * 2. For each locked package, make sure its checkout is the pinned commit, clean, and has
 *    its dependencies (installed without lifecycle scripts). Changed packages are built in
 *    a staging directory and swapped in, so a failure never leaves a half-updated checkout.
 * 3. Under pi's settings lock, rewrite `packages`: lockfile entries, our own entry, local paths.
 *    Every other npm or git entry is removed, and so is its checkout.
 *
 * A package that fails to update keeps its current settings entry and checkout (keep the
 * last good state), and the rest of the sync, revocations included, still applies.
 */

import { existsSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { type ClientConfig, loadConfig, loadLockfiles, type LoadLockfilesOptions, stateDirOf } from "./config.ts";
import { hasMissingDependencies, installDependencies, resolveNpmCommand, uninstallNpmPackage } from "./deps.ts";
import { freshCheckout, headOf, isDirty, originOf, remoteTip } from "./git.ts";
import { type LockfileEntry, mergeLockfiles, toSettingsEntry } from "./lockfile.ts";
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
import { checkoutPathOf, classifySettingsSource, cloneUrlOf, type GitSource, identityOf, insideRoot, isCommitSha } from "./source.ts";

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

export type PackageOutcome =
	| { identity: string; source: string; status: "verified"; commit: string }
	| { identity: string; source: string; status: "updated"; commit: string; from?: string; built: string[] }
	| { identity: string; source: string; status: "would-update"; commit: string; from?: string; reason: string }
	| { identity: string; source: string; status: "failed"; error: string };

export interface SyncReport {
	configured: boolean;
	dryRun: boolean;
	lockfiles: { location: string; from: "fetched" | "cached"; fetchError?: string }[];
	packages: PackageOutcome[];
	removed: { source: string; kind: "git" | "npm" }[];
	keptLocal: string[];
	keptSelf?: string;
	npmCommand?: { from: unknown; to: string[] };
	settingsChanged: boolean;
	warnings: string[];
}

export interface AppliedState {
	appliedAt: string;
	packages: { identity: string; source: string; commit: string }[];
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

	for (const entry of entries) {
		const identity = identityOf(entry.source);
		try {
			const outcome = await ensurePackage(entry, config, npm, opts, log);
			report.packages.push(outcome);
			if (outcome.status !== "failed") {
				desired.push({ identity, entry: toSettingsEntry(entry) });
				state.packages.push({ identity, source: entry.source.raw, commit: outcome.commit });
			}
		} catch (err) {
			const error = (err as Error).message;
			report.packages.push({ identity, source: entry.source.raw, status: "failed", error });
			const keep = currentById.get(identity);
			if (keep !== undefined) {
				desired.push({ identity, entry: keep });
				report.warnings.push(`${identity}: update failed, keeping ${sourceOf(keep)}: ${error}`);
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
		const plan = planPackages(Array.isArray(current.packages) ? current.packages : [], desired, opts.selfIdentity);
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
			} else {
				await uninstallNpmPackage(agentDir, r.identity, npm);
			}
			log(`removed ${r.source}`);
		} catch (err) {
			report.warnings.push(`${r.source}: removed from settings, but its files could not be deleted: ${(err as Error).message}`);
		}
	}

	writeFileAtomic(join(stateDirOf(agentDir), "state.json"), `${JSON.stringify(state, null, 2)}\n`);
	return report;
}

async function ensurePackage(
	entry: LockfileEntry,
	config: ClientConfig,
	npm: ReturnType<typeof resolveNpmCommand>,
	opts: SyncOptions,
	log: (m: string) => void,
): Promise<PackageOutcome> {
	const { source } = entry;
	const identity = identityOf(source);
	const dir = checkoutPathOf(opts.agentDir, source);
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
		if (hasMissingDependencies(dir)) {
			if (opts.dryRun) return { identity, source: source.raw, status: "would-update", commit: target, from: head, reason: "dependencies missing" };
			await installDependencies(dir, npm, entry.allowBuilds);
		}
		return { identity, source: source.raw, status: "verified", commit: target };
	}
	if (opts.dryRun) return { identity, source: source.raw, status: "would-update", commit: target, from: head, reason };

	log(`${identity}: ${reason}, installing ${target.slice(0, 12)}`);
	const staging = `${dir}.lockfile-staging`;
	const old = `${dir}.lockfile-old`;
	rmSync(staging, { recursive: true, force: true });
	rmSync(old, { recursive: true, force: true });
	try {
		await freshCheckout(staging, url, target);
		const installed = await installDependencies(staging, npm, entry.allowBuilds);
		if (existsSync(dir)) renameSync(dir, old);
		renameSync(staging, dir);
		rmSync(old, { recursive: true, force: true });
		return { identity, source: source.raw, status: "updated", commit: target, from: head, built: installed.built };
	} catch (err) {
		rmSync(staging, { recursive: true, force: true });
		if (!existsSync(dir) && existsSync(old)) renameSync(old, dir);
		throw err;
	}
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

export function formatReport(r: SyncReport): string[] {
	if (!r.configured) return ["pi-lockfile: no pi-lockfile.json, nothing enforced"];
	const lines: string[] = [];
	for (const p of r.packages) {
		switch (p.status) {
			case "verified":
				lines.push(`ok       ${p.identity} @ ${p.commit.slice(0, 12)}`);
				break;
			case "updated":
				lines.push(`updated  ${p.identity} ${p.from ? p.from.slice(0, 12) : "(new)"} -> ${p.commit.slice(0, 12)}${p.built.length ? ` (built ${p.built.join(", ")})` : ""}`);
				break;
			case "would-update":
				lines.push(`pending  ${p.identity} -> ${p.commit.slice(0, 12)} (${p.reason})`);
				break;
			case "failed":
				lines.push(`FAILED   ${p.identity}: ${p.error}`);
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
