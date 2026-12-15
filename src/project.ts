/**
 * Check a project's pi configuration against the last applied lists.
 *
 * Project packages load only after project trust is granted, and pi-lockfile cannot
 * rewrite them, so it reports instead: packages the lists do not allow (or allow at a
 * different commit), and project-local extension directories, which no list covers.
 */

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readJsonObject, sourceOf } from "./settings.ts";
import { classifySettingsSource } from "./source.ts";
import type { LockfileState } from "./sync.ts";

export interface ProjectFinding {
	source: string;
	problem: string;
}

export function checkProject(cwd: string, state: LockfileState | undefined): ProjectFinding[] {
	const findings: ProjectFinding[] = [];
	const settingsPath = join(cwd, ".pi", "settings.json");
	let settings: Record<string, any> = {};
	try {
		settings = readJsonObject(settingsPath);
	} catch (err) {
		findings.push({ source: settingsPath, problem: `unreadable: ${(err as Error).message}` });
	}
	const allowed = new Map((state?.packages ?? []).map((p) => [p.identity, p.source]));
	for (const pkg of Array.isArray(settings.packages) ? settings.packages : []) {
		const source = sourceOf(pkg);
		if (!source) continue;
		const kind = classifySettingsSource(source);
		if (kind.kind === "local" || kind.kind === "unknown") {
			findings.push({ source, problem: "local path, not covered by any list" });
		} else if (kind.kind === "npm") {
			findings.push({ source, problem: "npm source, not allowed" });
		} else {
			const allowedSource = allowed.get(kind.identity);
			const isDeltaOverUser = typeof pkg === "object" && pkg !== null && (pkg as any).autoload === false;
			if (allowedSource === undefined) findings.push({ source, problem: "not in any list" });
			else if (allowedSource !== source && !isDeltaOverUser) findings.push({ source, problem: `lists allow ${allowedSource}` });
		}
	}
	for (const dir of [join(cwd, ".pi", "extensions")]) {
		if (existsSync(dir) && readdirSync(dir).length > 0) {
			findings.push({ source: dir, problem: "project-local extensions, not covered by any list" });
		}
	}
	return findings;
}
