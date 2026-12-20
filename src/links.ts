/**
 * Shared links: every locked package, under its package.json `name`, in
 * `<agentDir>/node_modules`, so that locked packages can import each other.
 *
 * pi resolves a bare import in an extension (other than pi's own packages, which its
 * loader maps) the way Node does: from the importing file's real path upwards, through
 * each `node_modules` on the way. Every checkout pi-lockfile manages is below the agent
 * directory (`git/` for whole repositories, `pi-lockfile/git/` for worktrees), so that
 * walk passes `<agentDir>/node_modules` after the package's own `node_modules`. A link
 * there makes a locked package, at exactly its pinned commit, importable from any other
 * locked package: a companion extension's peer dependency (pi-permission-system for an
 * authorizer), or a monorepo sibling pinned at another commit. Nothing comes from npm.
 *
 * The links only fill gaps: a package's own installed dependencies are found first.
 *
 * pi-lockfile owns exactly the symlinks in that directory that point into its managed
 * checkouts. Everything else there (files, directories, other links) is left alone, and a
 * locked package whose name is taken by such an entry is not linked. Every sync rewrites
 * the owned links to match the packages in settings and removes the rest, dangling ones
 * included. Two locked packages with the same name get no link at all: neither is picked.
 */

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { STORE_DIR } from "./source.ts";

export const LINKS_DIR = "node_modules";

/** A package name npm would publish: optional `@scope/`, then a name; never a path. */
const NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;

export function isLinkableName(name: unknown): name is string {
	return typeof name === "string" && name.length <= 214 && NAME.test(name);
}

export interface LinkPlan {
	/** Links to create or repoint, name → absolute package directory. */
	link: { name: string; target: string }[];
	/** Owned links to delete. */
	unlink: { name: string; reason: string }[];
	warnings: string[];
}

/** Roots whose links pi-lockfile owns: pi's git checkouts and its own worktrees. */
export function managedRootsOf(agentDir: string): string[] {
	return [resolve(agentDir, "git"), resolve(agentDir, ...STORE_DIR.split("/"))];
}

function inside(roots: string[], path: string): boolean {
	return roots.some((r) => path.startsWith(r + sep));
}

/** The package.json `name` of a directory, or undefined. */
function packageNameOf(dir: string): string | undefined {
	try {
		const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf-8"));
		return typeof pkg?.name === "string" ? pkg.name : undefined;
	} catch {
		return undefined;
	}
}

interface Existing {
	/** Owned links: name → absolute target (which may no longer exist). */
	owned: Map<string, string>;
	/** Names held by anything that is not an owned link. */
	foreign: Set<string>;
}

function scan(linksDir: string, roots: string[]): Existing {
	const owned = new Map<string, string>();
	const foreign = new Set<string>();
	if (!existsSync(linksDir) || !statSync(linksDir).isDirectory()) return { owned, foreign };
	const visit = (path: string, name: string) => {
		const st = lstatSync(path);
		if (st.isSymbolicLink()) {
			const target = resolve(dirname(path), readlinkSync(path));
			if (inside(roots, target)) owned.set(name, target);
			else foreign.add(name);
		} else {
			foreign.add(name);
		}
	};
	for (const entry of readdirSync(linksDir)) {
		const path = join(linksDir, entry);
		if (entry.startsWith("@") && !lstatSync(path).isSymbolicLink() && lstatSync(path).isDirectory()) {
			for (const sub of readdirSync(path)) visit(join(path, sub), `${entry}/${sub}`);
		} else if (!entry.startsWith(".")) {
			visit(path, entry);
		}
	}
	return { owned, foreign };
}

/**
 * What to change in `<agentDir>/node_modules` so that it links exactly `packageDirs`
 * (the directories pi loads locked packages from) by name.
 */
export function planLinks(agentDir: string, packageDirs: string[]): LinkPlan {
	const roots = managedRootsOf(agentDir);
	const linksDir = resolve(agentDir, LINKS_DIR);
	const plan: LinkPlan = { link: [], unlink: [], warnings: [] };
	if (existsSync(linksDir) && !lstatSync(linksDir).isDirectory()) {
		plan.warnings.push(`${linksDir} is not a directory, so locked packages are not linked for each other`);
		return plan;
	}

	const byName = new Map<string, Set<string>>();
	for (const raw of packageDirs) {
		const dir = resolve(raw);
		if (!inside(roots, dir) || !existsSync(dir)) continue;
		const name = packageNameOf(dir);
		if (name === undefined) continue;
		if (!isLinkableName(name)) {
			plan.warnings.push(`${relative(agentDir, dir)}: package name ${JSON.stringify(name)} cannot be linked`);
			continue;
		}
		let dirs = byName.get(name);
		if (!dirs) byName.set(name, (dirs = new Set()));
		dirs.add(dir);
	}

	const { owned, foreign } = scan(linksDir, roots);
	const wanted = new Map<string, string>();
	for (const [name, dirs] of byName) {
		if (dirs.size > 1) {
			const where = [...dirs].map((d) => relative(agentDir, d)).sort().join(", ");
			plan.warnings.push(`two locked packages are named ${name} (${where}), so neither is linked for other packages to import`);
			continue;
		}
		const target = [...dirs][0]!;
		if (foreign.has(name)) {
			plan.warnings.push(`${join(linksDir, name)} exists and is not pi-lockfile's link, so ${name} is not linked`);
			continue;
		}
		wanted.set(name, target);
		if (owned.get(name) !== target) plan.link.push({ name, target });
	}
	for (const [name, target] of owned) {
		if (wanted.has(name)) continue;
		plan.unlink.push({ name, reason: existsSync(target) ? "no longer locked" : "dangling" });
	}
	plan.link.sort((a, b) => a.name.localeCompare(b.name));
	plan.unlink.sort((a, b) => a.name.localeCompare(b.name));
	return plan;
}

/** Apply a plan. Errors on one link become warnings; the others still apply. */
export function applyLinks(agentDir: string, plan: LinkPlan): string[] {
	const linksDir = resolve(agentDir, LINKS_DIR);
	const warnings: string[] = [];
	const pathOf = (name: string) => join(linksDir, ...name.split("/"));
	for (const { name } of plan.unlink) {
		try {
			rmSync(pathOf(name), { force: true });
		} catch (err) {
			warnings.push(`${pathOf(name)}: could not remove link: ${(err as Error).message}`);
		}
	}
	for (const { name, target } of plan.link) {
		const path = pathOf(name);
		try {
			mkdirSync(dirname(path), { recursive: true });
			// Create beside it and rename over, so the name never points nowhere.
			const tmp = `${path}.lockfile-link`;
			rmSync(tmp, { force: true });
			symlinkSync(relative(dirname(path), target), tmp, "dir");
			renameSync(tmp, path);
		} catch (err) {
			warnings.push(`${path}: could not link ${name}: ${(err as Error).message}`);
		}
	}
	// Drop scope directories, and the links directory itself, once empty.
	if (existsSync(linksDir) && lstatSync(linksDir).isDirectory()) {
		for (const entry of readdirSync(linksDir)) {
			const p = join(linksDir, entry);
			if (entry.startsWith("@") && lstatSync(p).isDirectory() && readdirSync(p).length === 0) rmdirSync(p);
		}
		if (readdirSync(linksDir).length === 0) rmdirSync(linksDir);
	}
	return warnings;
}
