#!/usr/bin/env node
/**
 * Standalone entry point, for checking from a shell and for an opt-in launch shim that
 * syncs before pi starts (so a revoked package never loads at all).
 *
 *   node src/cli.ts status            # what a sync would change
 *   node src/cli.ts sync              # apply
 *   node src/cli.ts sync --quiet      # for a shim: print only changes and problems
 *
 * Exit codes: 0 in sync / applied, 1 sync failed (nothing changed), 2 some packages failed,
 * 3 status found pending changes, 64 usage.
 */

import { resolve } from "node:path";
import { expandHome, getAgentDir } from "./config.ts";
import { selfIdentityOf } from "./extension.ts";
import { formatReport, sync } from "./sync.ts";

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
	if (dryRun && (report.settingsChanged || report.packages.some((p) => p.status === "would-update"))) return 3;
	return 0;
}

function usage(code: number): number {
	(code === 0 ? console.log : console.error)("usage: pi-lockfile [status|sync] [--agent-dir DIR] [--quiet]");
	return code;
}

main(process.argv.slice(2)).then(
	(code) => process.exit(code),
	(err) => {
		console.error(err);
		process.exit(1);
	},
);
