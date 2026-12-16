/**
 * Check a project's pi configuration against the last applied lockfiles.
 *
 * Project packages load only after project trust is granted, and pi-lockfile cannot
 * rewrite them, so it reports instead: packages no lockfile pins (or pinned at a
 * different commit), and project-local extension directories, which no lockfile covers.
 */

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readJsonObject, sourceOf } from "./settings.ts";
import { classifySettingsSource } from "./source.ts";
import type { AppliedState } from "./sync.ts";

export interface ProjectFinding {
	source: string;
	problem: string;
}

export function checkProject(cwd: string, state: AppliedState | undefined): ProjectFinding[] {
	const findings: ProjectFinding[] = [];
	const settingsPath = join(cwd, ".pi", "settings.json");
	let settings: Record<string, any> = {};
	try {
		settings = readJsonObject(settingsPath);
	} catch (err) {
		findings.push({ source: settingsPath, problem: `unreadable: ${(err as Error).message}` });
	}
	const all = state?.packages ?? [];
	// A package used from inside a monorepo does not pin the repository as a whole.
	const pinned = new Map(all.filter((p) => p.path === undefined).map((p) => [p.identity, p.source]));
	const byPath = new Set(all.filter((p) => p.path !== undefined).map((p) => p.identity));
	for (const pkg of Array.isArray(settings.packages) ? settings.packages : []) {
		const source = sourceOf(pkg);
		if (!source) continue;
		const kind = classifySettingsSource(source);
		if (kind.kind === "local" || kind.kind === "unknown") {
			findings.push({ source, problem: "local path, not covered by any lockfile" });
		} else if (kind.kind === "npm") {
			findings.push({ source, problem: "npm source, never locked" });
		} else {
			const pinnedSource = pinned.get(kind.identity);
			const isDeltaOverUser = typeof pkg === "object" && pkg !== null && (pkg as any).autoload === false;
			if (pinnedSource === undefined && byPath.has(kind.identity)) findings.push({ source, problem: "lockfiles pin only packages inside this repository" });
			else if (pinnedSource === undefined) findings.push({ source, problem: "not in any lockfile" });
			else if (pinnedSource !== source && !isDeltaOverUser) findings.push({ source, problem: `lockfile pins ${pinnedSource}` });
		}
	}
	for (const dir of [join(cwd, ".pi", "extensions")]) {
		if (existsSync(dir) && readdirSync(dir).length > 0) {
			findings.push({ source: dir, problem: "project-local extensions, not covered by any lockfile" });
		}
	}
	return findings;
}
