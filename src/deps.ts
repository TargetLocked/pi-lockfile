/**
 * Installing a package's runtime dependencies without lifecycle scripts.
 *
 * pi installs git packages with `npm install --omit=dev --legacy-peer-deps --no-audit
 * --no-fund` and no `--ignore-scripts`, so the package's own install scripts and every
 * dependency's run. pi-lockfile installs with the same arguments plus `--ignore-scripts`,
 * uses `npm ci` when the package ships a package-lock.json, and then runs the scripts of only
 * the dependencies a lockfile names in `allowBuilds` (like pnpm's onlyBuiltDependencies).
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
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
	const pkgPath = join(dir, "package.json");
	if (!existsSync(pkgPath)) return [];
	const pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
	const deps = pkg?.dependencies;
	if (!deps || typeof deps !== "object" || Array.isArray(deps)) return [];
	return Object.keys(deps);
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
	const present = (base: string, name: string) => {
		const nodeModules = resolve(base, "node_modules");
		const p = resolve(nodeModules, name);
		return p.startsWith(nodeModules + sep) && existsSync(p);
	};
	if (runtimeDependencies(dir).some((name) => !present(dir, name))) return true;
	return workspaceDirs(dir).some((w) => runtimeDependencies(w).some((name) => !present(w, name) && !present(dir, name)));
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
	const prefix = npm.args.filter((a) => a !== "--ignore-scripts");
	await run(npm.command, [...prefix, ...installArgs(npm.name, hasPackageLock)], {
		cwd: dir,
		env: { npm_config_ignore_scripts: "true", npm_config_fund: "false", npm_config_audit: "false" },
		timeoutMs: 600_000,
	});
	if (allowBuilds.length > 0) {
		if (npm.name === "bun") throw new Error("allowBuilds is not supported with bun");
		for (const name of allowBuilds) {
			if (!existsSync(join(dir, "node_modules", ...name.split("/")))) {
				throw new Error(`allowBuilds names ${name}, which is not installed in ${dir}`);
			}
		}
		await run(npm.command, [...prefix, "rebuild", ...allowBuilds], {
			cwd: dir,
			env: { npm_config_ignore_scripts: "false" },
			timeoutMs: 600_000,
		});
	}
	return { ran: true, usedPackageLock: hasPackageLock, built: [...allowBuilds] };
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
