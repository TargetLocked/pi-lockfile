/**
 * pi-lockfile: keep pi's packages pinned to the lockfiles you subscribe to.
 *
 * - On startup, syncs in the background: locked packages are checked out at their
 *   pinned commit and verified, everything else (except local paths) is removed.
 *   Changes take effect after `/lockfile reload`.
 * - Warns when a project declares packages or extensions outside the lockfiles.
 * - `/lockfile [status|sync|reload]`.
 */

import { dirname, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "./config.ts";
import { checkProject } from "./project.ts";
import { formatReport, needsReload, readState, type SyncReport, sync } from "./sync.ts";

const STATUS_KEY = "pi-lockfile";

/** `host/owner/repo` when pi-lockfile itself runs from a pi-managed git checkout. */
export function selfIdentityOf(agentDir: string, moduleUrl: string): string | undefined {
	const packageRoot = dirname(dirname(fileURLToPath(moduleUrl)));
	const rel = relative(`${agentDir}${sep}git`, packageRoot);
	if (!rel || rel.startsWith("..") || rel.split(sep).length < 3) return undefined;
	return rel.split(sep).join("/");
}

export default function piLockfile(pi: ExtensionAPI) {
	let running: Promise<SyncReport> | undefined;

	const agentDir = () => getAgentDir();
	const selfIdentity = () => selfIdentityOf(agentDir(), import.meta.url);

	function runSync(dryRun: boolean): Promise<SyncReport> {
		if (!dryRun && running) return running;
		const p = sync({ agentDir: agentDir(), selfIdentity: selfIdentity(), dryRun });
		if (!dryRun) {
			running = p;
			p.finally(() => {
				if (running === p) running = undefined;
			}).catch(() => {});
		}
		return p;
	}

	function warnAboutProject(cwd: string, notify: (msg: string, type: "info" | "warning" | "error") => void) {
		const findings = checkProject(cwd, readState(agentDir()));
		if (findings.length === 0) return;
		notify(
			[`pi-lockfile: this project declares resources outside your lockfiles:`, ...findings.map((f) => `  ${f.source}: ${f.problem}`)].join("\n"),
			"warning",
		);
	}

	pi.on("project_trust", async (event, ctx) => {
		warnAboutProject(event.cwd, (m, t) => ctx.ui.notify(m, t));
		return { trusted: "undecided" };
	});

	pi.on("session_start", async (event, ctx: ExtensionContext) => {
		if (event.reason !== "startup") return;
		// project_trust does not fire for a project trusted earlier, so check here as well.
		if (ctx.isProjectTrusted()) warnAboutProject(ctx.cwd, (m, t) => ctx.ui.notify(m, t));

		ctx.ui.setStatus(STATUS_KEY, "lockfile: syncing");
		void runSync(false)
			.then((report) => {
				if (!report.configured) return;
				const failed = report.packages.filter((p) => p.status === "failed");
				const reload = needsReload(report);
				if (!reload && failed.length === 0 && report.warnings.length === 0) return;
				const lines = formatReport(report).filter((l) => !l.startsWith("ok ") && !l.startsWith("local "));
				if (reload) lines.push("Run /lockfile reload to load the changes.");
				const severity = report.removed.length > 0 || failed.length > 0 ? "warning" : "info";
				ctx.ui.notify(`pi-lockfile:\n${lines.join("\n")}`, severity);
			})
			.catch((err: Error) => {
				ctx.ui.notify(`pi-lockfile: sync failed, packages left as they were.\n${err.message}`, "error");
			})
			.finally(() => ctx.ui.setStatus(STATUS_KEY, undefined));
	});

	pi.registerCommand("lockfile", {
		description: "Pinned packages: status (default), sync, reload",
		getArgumentCompletions: (prefix) =>
			["status", "sync", "reload"].filter((s) => s.startsWith(prefix)).map((s) => ({ value: s, label: s })),
		handler: async (args, ctx) => {
			const sub = args.trim() || "status";
			if (sub === "reload") {
				await ctx.reload();
				return;
			}
			if (sub !== "status" && sub !== "sync") {
				ctx.ui.notify(`pi-lockfile: unknown subcommand "${sub}" (status, sync, reload)`, "error");
				return;
			}
			let report: SyncReport;
			try {
				ctx.ui.setStatus(STATUS_KEY, sub === "sync" ? "lockfile: syncing" : "lockfile: checking");
				report = await runSync(sub === "status");
			} catch (err) {
				ctx.ui.notify(`pi-lockfile: ${sub} failed, packages left as they were.\n${(err as Error).message}`, "error");
				return;
			} finally {
				ctx.ui.setStatus(STATUS_KEY, undefined);
			}
			const lines = formatReport(report);
			if (sub === "status" && report.configured && !report.packages.some((p) => p.status === "would-update") && !report.settingsChanged) {
				lines.push("In sync.");
			}
			ctx.ui.notify(lines.join("\n"), report.packages.some((p) => p.status === "failed") ? "warning" : "info");
			if (sub === "sync" && needsReload(report)) {
				await ctx.reload();
				return;
			}
		},
	});
}
