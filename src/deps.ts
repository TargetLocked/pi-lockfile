/**
 * Installing a package's runtime dependencies without lifecycle scripts.
 *
 * pi installs git packages with `npm install --omit=dev --legacy-peer-deps --no-audit
 * --no-fund` and no `--ignore-scripts`, so the package's own install scripts and every
 * dependency's run. pi-lockfile installs with the same arguments plus `--ignore-scripts`,
 * uses `npm ci` when the package ships a package-lock.json, and then runs the scripts of only
 * the dependencies a lockfile names in `allowBuilds` (like pnpm's onlyBuiltDependencies).
 *
 * Packages inside a monorepo (`path` entries) are installed one of two ways:
 * - a member of the root's npm workspaces: `npm ci -w <path>` at the root, so transitive
 *   versions come from the root package-lock.json and sibling workspace packages are
 *   linked from the same checkout, i.e. the audited commit;
 * - anything else (for example a pnpm monorepo): only the package's runtime
 *   `dependencies` are installed into its own node_modules. Its package.json is not
 *   handed to npm, because devDependencies there often use pnpm-only specifiers
 *   (`catalog:`, `workspace:`) that npm rejects even with --omit=dev. With a root
 *   pnpm-lock.yaml, the versions and checksums come from it (see pnpm-lock.ts) and npm
 *   runs `npm ci`; a lockfile that cannot be reproduced is an error, not a fallback.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { pnpmInstallPlan } from "./pnpm-lock.ts";
import { run } from "./proc.ts";

export type PackageManagerName = "npm" | "pnpm" | "bun";

export interface NpmCommand {
	command: string;
	args: string[];
	name: PackageManagerName;
}

/** Same interpretation of pi's `npmCommand` setting as pi's own package manager. */
export function resolveNpmCommand(setting: unknown): NpmCommand {
	const argv = Array.isArray(setting) && setting.length > 0 && setting.every((x) => typeof x === "string") ? (setting as string[]) : ["npm"];
	const [command, ...args] = argv as [string, ...string[]];
	const norm = (c: string) => basename(c).replace(/\.(cmd|exe)$/i, "");
	const known = new Set(["npm", "pnpm", "bun"]);
	let name = norm(command);
	const sepIdx = args.lastIndexOf("--");
	if (sepIdx >= 0 && args[sepIdx + 1]) name = norm(args[sepIdx + 1]!);
	else if (!known.has(name)) name = args.map(norm).find((a) => known.has(a)) ?? name;
	if (!known.has(name)) throw new Error(`npmCommand ${JSON.stringify(argv)} does not name npm, pnpm or bun`);
	return { command, args, name: name as PackageManagerName };
}

export function runtimeDependencies(dir: string): string[] {
	return Object.keys(dependencySpecs(dir).dependencies ?? {});
}

function dependencySpecs(dir: string): { name?: string; dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> } {
	const pkgPath = join(dir, "package.json");
	if (!existsSync(pkgPath)) return {};
	const pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
	const pick = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, string>) : undefined);
	return { name: typeof pkg?.name === "string" ? pkg.name : undefined, dependencies: pick(pkg?.dependencies), optionalDependencies: pick(pkg?.optionalDependencies) };
}

/**
 * Package directories of an npm workspace root (`"workspaces": ["packages/*"]` or
 * `{"packages": [...]}`). Supports exact paths and a trailing `/*`, which is what pi
 * package monorepos use; anything fancier is ignored.
 */
export function workspaceDirs(dir: string): string[] {
	const pkgPath = join(dir, "package.json");
	if (!existsSync(pkgPath)) return [];
	const pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
	const ws = Array.isArray(pkg?.workspaces) ? pkg.workspaces : Array.isArray(pkg?.workspaces?.packages) ? pkg.workspaces.packages : [];
	const root = resolve(dir);
	const out: string[] = [];
	for (const pattern of ws) {
		if (typeof pattern !== "string" || pattern.includes("..")) continue;
		const candidates = pattern.endsWith("/*")
			? (() => {
					const parent = resolve(root, pattern.slice(0, -2));
					return existsSync(parent) ? readdirSync(parent).map((d) => join(parent, d)) : [];
				})()
			: [resolve(root, pattern)];
		for (const c of candidates) {
			if (c.startsWith(root + sep) && existsSync(join(c, "package.json")) && statSync(c).isDirectory()) out.push(c);
		}
	}
	return out;
}

/** Whether installing at `dir` would install anything: its own dependencies or its workspaces'. */
export function needsInstall(dir: string): boolean {
	return runtimeDependencies(dir).length > 0 || workspaceDirs(dir).some((w) => runtimeDependencies(w).length > 0);
}

/**
 * pi's own test for a git package whose dependencies need installing, extended to
 * workspaces: a workspace's dependency may sit in its own node_modules or be hoisted.
 */
export function hasMissingDependencies(dir: string): boolean {
	if (runtimeDependencies(dir).some((name) => !presentIn(dir, name))) return true;
	return workspaceDirs(dir).some((w) => runtimeDependencies(w).some((name) => !presentIn(w, name) && !presentIn(dir, name)));
}

function installArgs(pm: PackageManagerName, hasPackageLock: boolean): string[] {
	switch (pm) {
		case "npm":
			return [hasPackageLock ? "ci" : "install", "--omit=dev", "--legacy-peer-deps", "--no-audit", "--no-fund", "--ignore-scripts"];
		case "pnpm":
			return [
				"install",
				"--prod",
				"--ignore-scripts",
				"--config.auto-install-peers=false",
				"--config.strict-peer-dependencies=false",
				"--config.strict-dep-builds=false",
				...(hasPackageLock ? ["--frozen-lockfile"] : []),
			];
		case "bun":
			return ["install", "--omit=dev", "--omit=peer", "--ignore-scripts", ...(hasPackageLock ? ["--frozen-lockfile"] : [])];
	}
}

function packageLockFor(pm: PackageManagerName, dir: string): boolean {
	const names = { npm: ["package-lock.json", "npm-shrinkwrap.json"], pnpm: ["pnpm-lock.yaml"], bun: ["bun.lock", "bun.lockb"] }[pm];
	return names.some((n) => existsSync(join(dir, n)));
}

export interface InstallResult {
	ran: boolean;
	usedPackageLock: boolean;
	built: string[];
}

export async function installDependencies(dir: string, npm: NpmCommand, allowBuilds: string[]): Promise<InstallResult> {
	if (!needsInstall(dir)) {
		if (allowBuilds.length > 0) throw new Error(`allowBuilds is set but ${dir} declares no dependencies`);
		return { ran: false, usedPackageLock: false, built: [] };
	}
	const hasPackageLock = packageLockFor(npm.name, dir);
	await runInstall(dir, npm, hasPackageLock);
	await runAllowedBuilds([dir], npm, allowBuilds);
	return { ran: true, usedPackageLock: hasPackageLock, built: [...allowBuilds] };
}

async function runInstall(dir: string, npm: NpmCommand, hasPackageLock: boolean, extra: string[] = []): Promise<void> {
	const prefix = npm.args.filter((a) => a !== "--ignore-scripts");
	await run(npm.command, [...prefix, ...installArgs(npm.name, hasPackageLock), ...extra], {
		cwd: dir,
		env: { npm_config_ignore_scripts: "true", npm_config_fund: "false", npm_config_audit: "false" },
		timeoutMs: 600_000,
	});
}

/** Run the install scripts of the named dependencies, each in the directory it was installed under. */
async function runAllowedBuilds(dirs: string[], npm: NpmCommand, allowBuilds: string[]): Promise<void> {
	if (allowBuilds.length === 0) return;
	if (npm.name === "bun") throw new Error("allowBuilds is not supported with bun");
	const prefix = npm.args.filter((a) => a !== "--ignore-scripts");
	const byDir = new Map<string, string[]>();
	for (const name of allowBuilds) {
		const dir = dirs.find((d) => existsSync(join(d, "node_modules", ...name.split("/"))));
		if (!dir) throw new Error(`allowBuilds names ${name}, which is not installed in ${dirs.join(" or ")}`);
		byDir.set(dir, [...(byDir.get(dir) ?? []), name]);
	}
	for (const [dir, names] of byDir) {
		await run(npm.command, [...prefix, "rebuild", ...names], {
			cwd: dir,
			env: { npm_config_ignore_scripts: "false" },
			timeoutMs: 600_000,
		});
	}
}

// ---------- packages inside a monorepo (`path` entries) ----------

export interface SubdirLayout {
	/** Paths that are members of the root's npm workspaces. */
	workspace: string[];
	/** Paths installed on their own. */
	standalone: string[];
}

export function subdirLayout(root: string, paths: string[]): SubdirLayout {
	const members = new Set(workspaceDirs(root).map((d) => resolve(d)));
	const workspace = paths.filter((p) => members.has(resolve(root, p)));
	return { workspace, standalone: paths.filter((p) => !workspace.includes(p)) };
}

/**
 * The workspace members `paths` pull in through `dependencies` and `optionalDependencies`
 * on sibling package names, themselves included. npm links these from the checkout.
 */
export function workspaceClosure(root: string, paths: string[]): string[] {
	const byName = new Map<string, string>();
	for (const dir of workspaceDirs(root)) {
		const name = dependencySpecs(dir).name;
		if (name) byName.set(name, dir);
	}
	const seen = new Set<string>();
	const queue = paths.map((p) => resolve(root, p));
	while (queue.length > 0) {
		const dir = queue.shift()!;
		if (seen.has(dir)) continue;
		seen.add(dir);
		const specs = dependencySpecs(dir);
		for (const name of [...Object.keys(specs.dependencies ?? {}), ...Object.keys(specs.optionalDependencies ?? {})]) {
			const sibling = byName.get(name);
			if (sibling && !seen.has(sibling)) queue.push(sibling);
		}
	}
	return [...seen];
}

function presentIn(base: string, name: string): boolean {
	const nodeModules = resolve(base, "node_modules");
	const p = resolve(nodeModules, name);
	return p.startsWith(nodeModules + sep) && existsSync(p);
}

export function subdirNeedsInstall(root: string, paths: string[]): boolean {
	return paths.some((p) => runtimeDependencies(resolve(root, p)).length > 0);
}

export function hasMissingSubdirDependencies(root: string, paths: string[]): boolean {
	const { workspace, standalone } = subdirLayout(root, paths);
	const missingAt = (dir: string, alsoRoot: boolean) =>
		runtimeDependencies(dir).some((name) => !presentIn(dir, name) && !(alsoRoot && presentIn(root, name)));
	if (workspace.length > 0 && workspaceClosure(root, workspace).some((dir) => missingAt(dir, true))) return true;
	return standalone.some((p) => missingAt(resolve(root, p), false));
}

const DEPS_ONLY_DIR = ".pi-lockfile-deps";

/** `file:` specs are relative to the package; make them absolute for an install elsewhere. */
function rebase(deps: Record<string, string> | undefined, dir: string): Record<string, string> | undefined {
	if (!deps) return undefined;
	return Object.fromEntries(
		Object.entries(deps).map(([name, spec]) => {
			const m = typeof spec === "string" ? spec.match(/^file:(.+)$/) : null;
			return [name, m && !m[1]!.startsWith("/") ? `file:${resolve(dir, m[1]!)}` : spec];
		}),
	);
}

/** Install what the packages at `paths` inside the checkout at `root` need at runtime. */
export async function installSubdirDependencies(root: string, paths: string[], npm: NpmCommand, allowBuilds: string[]): Promise<InstallResult> {
	if (!subdirNeedsInstall(root, paths)) {
		if (allowBuilds.length > 0) throw new Error(`allowBuilds is set but ${paths.join(", ")} declare no dependencies`);
		return { ran: false, usedPackageLock: false, built: [] };
	}
	const { workspace, standalone } = subdirLayout(root, paths);
	let usedPackageLock = false;
	const dirs: string[] = [];
	if (workspace.some((p) => runtimeDependencies(resolve(root, p)).length > 0)) {
		if (npm.name !== "npm") {
			throw new Error(`${workspace.join(", ")} are npm workspace packages, which pi-lockfile installs with npm, but npmCommand runs ${npm.name}`);
		}
		usedPackageLock = packageLockFor("npm", root);
		await runInstall(root, npm, usedPackageLock, workspace.flatMap((p) => ["--workspace", p]));
		dirs.push(root, ...workspace.map((p) => resolve(root, p)));
	}
	for (const p of standalone) {
		const dir = resolve(root, p);
		const specs = dependencySpecs(dir);
		if (Object.keys(specs.dependencies ?? {}).length === 0) continue;
		if (packageLockFor(npm.name, dir)) {
			await runInstall(dir, npm, true);
			usedPackageLock = true;
			dirs.push(dir);
			continue;
		}
		let plan: ReturnType<typeof pnpmInstallPlan>;
		try {
			plan = pnpmInstallPlan(root, dir);
		} catch (e) {
			throw new Error(`${p}: cannot pin its dependencies from the repository's pnpm-lock.yaml: ${(e as Error).message}`);
		}
		if (plan) {
			if (npm.name !== "npm") throw new Error(`${p} is locked by the repository's pnpm-lock.yaml, which pi-lockfile installs with npm, but npmCommand runs ${npm.name}`);
			await installDependenciesOnly(root, dir, plan.manifest, npm, plan.packageLock);
			usedPackageLock = true;
		} else {
			await installDependenciesOnly(root, dir, { dependencies: rebase(specs.dependencies, dir), optionalDependencies: rebase(specs.optionalDependencies, dir) }, npm);
		}
		dirs.push(dir);
	}
	await runAllowedBuilds(dirs, npm, allowBuilds);
	return { ran: true, usedPackageLock, built: [...allowBuilds] };
}

/**
 * Install `dependencies` and `optionalDependencies` into dir/node_modules, from a manifest of
 * just those (and `npm ci` with `packageLock` when given).
 */
async function installDependenciesOnly(
	root: string,
	dir: string,
	deps: { dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> },
	npm: NpmCommand,
	packageLock?: Record<string, unknown>,
): Promise<void> {
	// Inside the checkout (untracked, removed afterwards), so node_modules can be renamed into place.
	const work = join(root, DEPS_ONLY_DIR);
	rmSync(work, { recursive: true, force: true });
	mkdirSync(work, { recursive: true });
	try {
		const manifest = {
			name: "pi-lockfile-deps",
			version: "0.0.0",
			private: true,
			dependencies: deps.dependencies,
			optionalDependencies: deps.optionalDependencies,
		};
		writeFileSync(join(work, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
		if (packageLock) writeFileSync(join(work, "package-lock.json"), `${JSON.stringify(packageLock, null, 2)}\n`);
		await runInstall(work, npm, packageLock !== undefined);
		const target = join(dir, "node_modules");
		rmSync(target, { recursive: true, force: true });
		if (existsSync(join(work, "node_modules"))) renameSync(join(work, "node_modules"), target);
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

export async function uninstallNpmPackage(agentDir: string, name: string, npm: NpmCommand): Promise<void> {
	const root = join(agentDir, "npm");
	if (!existsSync(join(root, "node_modules", ...name.split("/")))) return;
	const prefix = npm.args.filter((a) => a !== "--ignore-scripts");
	const args =
		npm.name === "bun"
			? ["remove", name, "--cwd", root]
			: npm.name === "pnpm"
				? ["remove", name, "--prefix", root, "--ignore-scripts"]
				: ["uninstall", name, "--prefix", root, "--legacy-peer-deps", "--no-audit", "--no-fund", "--ignore-scripts"];
	await run(npm.command, [...prefix, ...args], { env: { npm_config_ignore_scripts: "true" }, timeoutMs: 300_000 });
}
