#!/usr/bin/env node
/**
 * Standalone entry point, for checking from a shell and for an opt-in launch shim that
 * syncs before pi starts (so a revoked package never loads at all).
 *
 *   node src/cli.ts status            # what a sync would change
 *   node src/cli.ts sync              # apply
 *   node src/cli.ts sync --quiet      # for a shim: print only changes and problems
 *   node src/cli.ts validate a.json b.json   # check lockfiles the way clients will read them
 *
 * Exit codes: 0 in sync / applied / valid, 1 sync failed (nothing changed) or invalid
 * lockfile, 2 some packages failed, 3 status found pending changes, 64 usage.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expandHome, getAgentDir, stripBom } from "./config.ts";
import { selfIdentityOf } from "./extension.ts";
import { mergeLockfiles, type ParsedLockfile, parseLockfile } from "./lockfile.ts";
import { formatReport, hasLinkChanges, sync } from "./sync.ts";

async function main(argv: string[]): Promise<number> {
	const args = [...argv];
	let agentDir = getAgentDir();
	let quiet = false;
	const positional: string[] = [];
	while (args.length > 0) {
		const a = args.shift()!;
		if (a === "--agent-dir") agentDir = resolve(expandHome(args.shift() ?? ""));
		else if (a === "--quiet" || a === "-q") quiet = true;
		else if (a === "-h" || a === "--help") return usage(0);
		else positional.push(a);
	}
	const command = positional[0] ?? "status";
	if (command === "validate") return validate(positional.slice(1));
	if (positional.length > 1 || (command !== "status" && command !== "sync")) return usage(64);

	const dryRun = command === "status";
	let report;
	try {
		report = await sync({
			agentDir,
			selfIdentity: selfIdentityOf(agentDir, import.meta.url),
			dryRun,
			log: quiet ? undefined : (m) => console.error(m),
		});
	} catch (err) {
		console.error(`pi-lockfile: ${command} failed, packages left as they were.\n${(err as Error).message}`);
		return 1;
	}
	const lines = formatReport(report).filter((l) => !quiet || !(l.startsWith("ok ") || l.startsWith("local ")));
	if (lines.length) console.log(lines.join("\n"));
	if (report.packages.some((p) => p.status === "failed")) return 2;
	if (dryRun && (report.settingsChanged || report.packages.some((p) => p.status === "would-update") || hasLinkChanges(report))) return 3;
	return 0;
}

/** Parse each lockfile and merge them all, exactly as a client subscribed to all of them would. */
function validate(files: string[]): number {
	if (files.length === 0) return usage(64);
	const parsed: ParsedLockfile[] = [];
	let ok = true;
	for (const file of files) {
		try {
			const lockfile = parseLockfile(JSON.parse(stripBom(readFileSync(file, "utf-8"))), file);
			parsed.push(lockfile);
			console.log(`ok       ${file}: ${lockfile.entries.length} package(s)`);
		} catch (err) {
			ok = false;
			console.error(`invalid  ${(err as Error).message}`);
		}
	}
	if (ok && parsed.length > 1) {
		try {
			mergeLockfiles(parsed);
		} catch (err) {
			ok = false;
			console.error((err as Error).message);
		}
	}
	return ok ? 0 : 1;
}

function usage(code: number): number {
	(code === 0 ? console.log : console.error)(
		"usage: pi-lockfile [status|sync] [--agent-dir DIR] [--quiet]\n       pi-lockfile validate LOCKFILE...",
	);
	return code;
}

main(process.argv.slice(2)).then(
	(code) => process.exit(code),
	(err) => {
		console.error(err);
		process.exit(1);
	},
);
