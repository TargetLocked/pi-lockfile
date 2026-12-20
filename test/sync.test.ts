/**
 * End-to-end sync against throwaway upstream git repos on disk. No network: clones are
 * redirected to file:// URLs and the one dependency is a local tarball.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { checkProject } from "../src/project.ts";
import { readState, sync, type SyncReport } from "../src/sync.ts";

const GIT_ENV = {
	...process.env,
	GIT_AUTHOR_NAME: "t",
	GIT_AUTHOR_EMAIL: "t@example.test",
	GIT_COMMITTER_NAME: "t",
	GIT_COMMITTER_EMAIL: "t@example.test",
	GIT_CONFIG_NOSYSTEM: "1",
};

function sh(cmd: string, args: string[], cwd?: string): string {
	return execFileSync(cmd, args, { cwd, env: GIT_ENV, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function commitAll(dir: string, message: string): string {
	sh("git", ["add", "-A"], dir);
	sh("git", ["commit", "-q", "-m", message], dir);
	return sh("git", ["rev-parse", "HEAD"], dir);
}

const root = mkdtempSync(join(tmpdir(), "pi-lockfile-it-"));
const upstream = join(root, "upstream");
const agentDir = join(root, "agent");
const lockfilePath = join(root, "lockfiles", "base.json");
const settingsPath = join(agentDir, "settings.json");
const HOST = "example.test";
const cloneUrl = (s: { host: string; path: string }) => `file://${join(upstream, s.host, s.path)}`;

let toolsV1 = "";
let toolsV2 = "";
let devTip1 = "";

function makeRepo(path: string): string {
	const dir = join(upstream, HOST, path);
	mkdirSync(dir, { recursive: true });
	sh("git", ["init", "-q", "-b", "main", dir]);
	return dir;
}

function writeLockfile(packages: unknown[], path = lockfilePath) {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, JSON.stringify({ lockfileVersion: 1, packages }, null, 2));
}

function settings(): Record<string, any> {
	return JSON.parse(readFileSync(settingsPath, "utf-8"));
}

async function run(extra: Partial<Parameters<typeof sync>[0]> = {}): Promise<SyncReport> {
	return sync({ agentDir, cloneUrl, selfIdentity: `${HOST}/me/pi-lockfile`, ...extra });
}

const statusOf = (r: SyncReport, id: string) => r.packages.find((p) => p.identity === `${HOST}/${id}`)?.status;

before(() => {
	// A dependency with an install script that leaves a marker when it runs.
	const depSrc = join(root, "dep-src");
	mkdirSync(depSrc, { recursive: true });
	writeFileSync(
		join(depSrc, "package.json"),
		JSON.stringify({ name: "dep", version: "1.0.0", scripts: { install: "node -e \"require('fs').writeFileSync('built.txt','x')\"" } }),
	);
	writeFileSync(join(depSrc, "index.js"), "module.exports = 1;\n");
	sh("npm", ["pack", "--silent", "--pack-destination", root], depSrc);

	// acme/pi-tools: depends on the tarball and has its own postinstall.
	const tools = makeRepo("acme/pi-tools");
	writeFileSync(join(tools, "dep-1.0.0.tgz"), readFileSync(join(root, "dep-1.0.0.tgz")));
	writeFileSync(
		join(tools, "package.json"),
		JSON.stringify({
			name: "pi-tools",
			version: "1.0.0",
			pi: { extensions: ["./index.ts"] },
			dependencies: { dep: "file:./dep-1.0.0.tgz" },
			scripts: { postinstall: "node -e \"require('fs').writeFileSync('root-built.txt','x')\"" },
		}),
	);
	writeFileSync(join(tools, "index.ts"), "export default function () {}\n");
	toolsV1 = commitAll(tools, "v1");
	writeFileSync(join(tools, "index.ts"), "export default function () { /* v2 */ }\n");
	toolsV2 = commitAll(tools, "v2");

	// me/dev-ext: tracked by branch, no dependencies.
	const dev = makeRepo("me/dev-ext");
	writeFileSync(join(dev, "index.ts"), "export default function () {}\n");
	devTip1 = commitAll(dev, "dev 1");

	// A package that no lockfile pins, already installed by pi.
	mkdirSync(join(agentDir, "git", HOST, "old", "thing"), { recursive: true });
	writeFileSync(join(agentDir, "git", HOST, "old", "thing", "index.ts"), "");

	writeFileSync(
		settingsPath,
		JSON.stringify(
			{
				defaultModel: "some-model",
				packages: ["npm:evil@1.0.0", "./my-dev-ext", `git:${HOST}/old/thing@v1`, `git:${HOST}/acme/pi-tools@main`],
			},
			null,
			2,
		),
	);
	writeFileSync(join(agentDir, "pi-lockfile.json"), JSON.stringify({ lockfiles: [lockfilePath] }));
});

after(() => rmSync(root, { recursive: true, force: true }));

describe("sync", () => {
	it("does nothing without a config", async () => {
		const empty = mkdtempSync(join(tmpdir(), "pi-lockfile-empty-"));
		const r = await sync({ agentDir: empty });
		assert.equal(r.configured, false);
		rmSync(empty, { recursive: true, force: true });
	});

	it("installs pinned and unpinned entries, removes the rest, keeps local paths", async () => {
		writeLockfile([{ source: `git:${HOST}/acme/pi-tools@${toolsV1}`, skills: [] }, { source: `git:${HOST}/me/dev-ext@main`, unpinned: true }]);

		const dry = await run({ dryRun: true });
		assert.equal(statusOf(dry, "acme/pi-tools"), "would-update");
		assert.equal(settings().packages.length, 4, "dry run changes nothing");

		const r = await run();
		assert.deepEqual(r.packages.map((p) => p.status), ["updated", "updated"]);
		const s = settings();
		assert.equal(s.defaultModel, "some-model", "other settings untouched");
		assert.deepEqual(s.packages, [{ source: `git:${HOST}/acme/pi-tools@${toolsV1}`, skills: [] }, `git:${HOST}/me/dev-ext@main`, "./my-dev-ext"]);
		assert.deepEqual(s.npmCommand, ["npm", "--ignore-scripts"]);
		assert.deepEqual(r.removed.map((x) => x.source).sort(), [`git:${HOST}/old/thing@v1`, "npm:evil@1.0.0"]);
		assert.equal(existsSync(join(agentDir, "git", HOST, "old")), false, "removed checkout and its empty parent deleted");

		const tools = join(agentDir, "git", HOST, "acme", "pi-tools");
		assert.equal(sh("git", ["rev-parse", "HEAD"], tools), toolsV1);
		assert.ok(existsSync(join(tools, "node_modules", "dep", "index.js")), "dependency installed");
		assert.equal(existsSync(join(tools, "node_modules", "dep", "built.txt")), false, "dependency script did not run");
		assert.equal(existsSync(join(tools, "root-built.txt")), false, "package's own script did not run");
		assert.equal(sh("git", ["rev-parse", "HEAD"], join(agentDir, "git", HOST, "me", "dev-ext")), devTip1);

		const state = readState(agentDir);
		assert.deepEqual(state?.packages.map((p) => p.commit), [toolsV1, devTip1]);
	});

	it("verifies without changes on a second run", async () => {
		const r = await run();
		assert.deepEqual(r.packages.map((p) => p.status), ["verified", "verified"]);
		assert.equal(r.settingsChanged, false);
	});

	it("restores a modified checkout", async () => {
		const tools = join(agentDir, "git", HOST, "acme", "pi-tools");
		writeFileSync(join(tools, "index.ts"), "evil();\n");
		const r = await run();
		assert.equal(statusOf(r, "acme/pi-tools"), "updated");
		assert.equal(readFileSync(join(tools, "index.ts"), "utf-8"), "export default function () {}\n");
	});

	it("moves to a new pin and runs only allowed builds", async () => {
		writeLockfile([
			{ source: `git:${HOST}/acme/pi-tools@${toolsV2}`, skills: [], allowBuilds: ["dep"] },
			{ source: `git:${HOST}/me/dev-ext@main`, unpinned: true },
		]);
		const r = await run();
		assert.equal(statusOf(r, "acme/pi-tools"), "updated");
		const tools = join(agentDir, "git", HOST, "acme", "pi-tools");
		assert.equal(sh("git", ["rev-parse", "HEAD"], tools), toolsV2);
		assert.ok(existsSync(join(tools, "node_modules", "dep", "built.txt")), "allowed build ran");
		assert.equal(existsSync(join(tools, "root-built.txt")), false, "package's own script still did not run");
	});

	it("follows an unpinned branch", async () => {
		const dev = join(upstream, HOST, "me", "dev-ext");
		writeFileSync(join(dev, "index.ts"), "export default function () { /* 2 */ }\n");
		const tip2 = commitAll(dev, "dev 2");
		const r = await run();
		assert.equal(statusOf(r, "me/dev-ext"), "updated");
		assert.equal(sh("git", ["rev-parse", "HEAD"], join(agentDir, "git", HOST, "me", "dev-ext")), tip2);
	});

	it("keeps the last good entry when an update fails, and still applies removals", async () => {
		const s = settings();
		s.packages.push("npm:sneaky@2.0.0");
		writeFileSync(settingsPath, JSON.stringify(s, null, 2));
		writeLockfile([{ source: `git:${HOST}/acme/pi-tools@${"c".repeat(40)}` }, { source: `git:${HOST}/me/dev-ext@main`, unpinned: true }]);

		const r = await run();
		assert.equal(statusOf(r, "acme/pi-tools"), "failed");
		const after = settings();
		assert.deepEqual(after.packages[0], { source: `git:${HOST}/acme/pi-tools@${toolsV2}`, skills: [] }, "old entry kept");
		assert.ok(!after.packages.includes("npm:sneaky@2.0.0"), "removal still applied");
		assert.equal(sh("git", ["rev-parse", "HEAD"], join(agentDir, "git", HOST, "acme", "pi-tools")), toolsV2, "checkout untouched");
		assert.equal(existsSync(join(agentDir, "git", HOST, "acme", "pi-tools.lockfile-staging")), false, "staging cleaned up");
	});

	it("installs from a SHA-256 repository", async () => {
		const dir = join(upstream, HOST, "me", "sha256-ext");
		mkdirSync(dir, { recursive: true });
		sh("git", ["init", "-q", "-b", "main", "--object-format=sha256", dir]);
		writeFileSync(join(dir, "index.ts"), "export default function () {}\n");
		const sha = commitAll(dir, "sha256 1");
		assert.equal(sha.length, 64);
		const keep = settings().packages[0];
		writeLockfile([keep, { source: `git:${HOST}/me/sha256-ext@${sha}` }]);
		const r = await run();
		assert.equal(statusOf(r, "me/sha256-ext"), "updated");
		assert.equal(sh("git", ["rev-parse", "HEAD"], join(agentDir, "git", HOST, "me", "sha256-ext")), sha);
	});

	it("installs the dependencies of an npm workspace monorepo from its root lockfile", async () => {
		const dir = makeRepo("acme/mono");
		mkdirSync(join(dir, "packages", "a", "src"), { recursive: true });
		mkdirSync(join(dir, "packages", "b", "src"), { recursive: true });
		writeFileSync(join(dir, "packages", "a", "dep-1.0.0.tgz"), readFileSync(join(root, "dep-1.0.0.tgz")));
		writeFileSync(
			join(dir, "package.json"),
			JSON.stringify({ name: "mono", private: true, workspaces: ["packages/*"], pi: { extensions: ["./packages/a/src/index.ts", "./packages/b/src/index.ts"] } }),
		);
		writeFileSync(join(dir, "packages", "a", "package.json"), JSON.stringify({ name: "a", version: "1.0.0", dependencies: { dep: "file:./dep-1.0.0.tgz" } }));
		writeFileSync(join(dir, "packages", "b", "package.json"), JSON.stringify({ name: "b", version: "1.0.0" }));
		writeFileSync(join(dir, "packages", "a", "src", "index.ts"), "export default function () {}\n");
		writeFileSync(join(dir, "packages", "b", "src", "index.ts"), "export default function () {}\n");
		sh("npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"], dir);
		const sha = commitAll(dir, "mono 1");
		const keep = settings().packages[0];
		writeLockfile([keep, { source: `git:${HOST}/acme/mono@${sha}`, extensions: ["packages/a/src/index.ts"] }]);
		const r = await run();
		assert.equal(statusOf(r, "acme/mono"), "updated");
		const checkout = join(agentDir, "git", HOST, "acme", "mono");
		assert.ok(existsSync(join(checkout, "node_modules", "dep", "index.js")), "workspace dependency installed");
		assert.equal(existsSync(join(checkout, "node_modules", "dep", "built.txt")), false, "its install script did not run");
		const again = await run();
		assert.equal(statusOf(again, "acme/mono"), "verified", "nothing missing on the next sync");
	});

	it("applies nothing when lockfiles disagree", async () => {
		const second = join(root, "lockfiles", "laptop.json");
		writeLockfile([{ source: `git:${HOST}/acme/pi-tools@${toolsV1}` }], second);
		writeLockfile([{ source: `git:${HOST}/acme/pi-tools@${toolsV2}` }]);
		writeFileSync(join(agentDir, "pi-lockfile.json"), JSON.stringify({ lockfiles: [lockfilePath, second] }));
		const before = readFileSync(settingsPath, "utf-8");
		await assert.rejects(run(), /lockfiles disagree/);
		assert.equal(readFileSync(settingsPath, "utf-8"), before);
		writeFileSync(join(agentDir, "pi-lockfile.json"), JSON.stringify({ lockfiles: [lockfilePath] }));
	});

	it("falls back to the cached copy of an unreachable lockfile, but not of an invalid one", async () => {
		const url = "https://lockfiles.example.test/base.json";
		writeFileSync(join(agentDir, "pi-lockfile.json"), JSON.stringify({ lockfiles: [url] }));
		const doc = JSON.stringify({ lockfileVersion: 1, packages: [{ source: `git:${HOST}/acme/pi-tools@${toolsV2}` }] });
		const ok = (async () => new Response(doc, { status: 200 })) as typeof fetch;
		const down = (async () => {
			throw new Error("network down");
		}) as typeof fetch;
		const broken = (async () => new Response("{", { status: 200 })) as typeof fetch;

		assert.equal((await run({ fetchImpl: ok })).lockfiles[0]?.from, "fetched");
		const cached = await run({ fetchImpl: down });
		assert.equal(cached.lockfiles[0]?.from, "cached");
		assert.match(cached.warnings.join("\n"), /cached copy \(network down\)/);
		await assert.rejects(run({ fetchImpl: broken }), /not valid JSON/);
		writeFileSync(join(agentDir, "pi-lockfile.json"), JSON.stringify({ lockfiles: [lockfilePath] }));
	});
});

describe("checkProject", () => {
	it("flags project packages outside the applied lockfiles", () => {
		const project = join(root, "project");
		mkdirSync(join(project, ".pi", "extensions"), { recursive: true });
		writeFileSync(join(project, ".pi", "extensions", "x.ts"), "");
		writeFileSync(
			join(project, ".pi", "settings.json"),
			JSON.stringify({
				packages: [`git:${HOST}/acme/pi-tools@${toolsV2}`, `git:${HOST}/acme/pi-tools-fork@${toolsV1}`, "npm:x@1.0.0", "./local"],
			}),
		);
		const findings = checkProject(project, readState(agentDir));
		assert.deepEqual(
			findings.map((f) => f.problem),
			["not in any lockfile", "npm source, never locked", "local path, not covered by any lockfile", "project-local extensions, not covered by any lockfile"],
		);
	});
});

describe("monorepo packages by path", () => {
	const wt = (repo: string, commit: string) => join(agentDir, "pi-lockfile", "git", HOST, ...`${repo}@${commit.slice(0, 12)}`.split("/"));
	const bare = (repo: string) => join(agentDir, "pi-lockfile", "repos", HOST, ...`${repo}.git`.split("/"));
	const storeSource = (repo: string, commit: string, path: string) => `./pi-lockfile/git/${HOST}/${repo}@${commit.slice(0, 12)}/${path}`;
	// Linked worktrees of a bare clone; `git worktree list` also names the bare clone itself.
	const worktrees = (repo: string) =>
		sh("git", ["worktree", "list", "--porcelain"], bare(repo))
			.split("\n\n")
			.filter((block) => block.startsWith("worktree ") && !block.split("\n").includes("bare"));
	const storeEntries = () => settings().packages.filter((p: any) => (typeof p === "string" ? p : p.source).includes("pi-lockfile/git"));
	let wsV1 = "";
	let wsV2 = "";
	let pnpmV1 = "";

	before(() => {
		writeFileSync(join(agentDir, "pi-lockfile.json"), JSON.stringify({ lockfiles: [lockfilePath] }));

		// An npm workspace monorepo with a root package-lock.json and no root pi manifest:
		// a depends on its sibling c, and c on the tarball; b has no dependencies.
		const ws = makeRepo("acme/ws-mono");
		for (const name of ["a", "b", "c"]) mkdirSync(join(ws, "packages", name), { recursive: true });
		writeFileSync(join(ws, "package.json"), JSON.stringify({ name: "ws-mono", private: true, workspaces: ["packages/*"] }));
		writeFileSync(
			join(ws, "packages", "a", "package.json"),
			JSON.stringify({ name: "@acme/a", version: "1.0.0", pi: { extensions: ["./index.ts"] }, dependencies: { "@acme/c": "1.0.0" } }),
		);
		writeFileSync(join(ws, "packages", "b", "package.json"), JSON.stringify({ name: "@acme/b", version: "1.0.0", pi: { extensions: ["./index.ts"] } }));
		writeFileSync(join(ws, "packages", "c", "dep-1.0.0.tgz"), readFileSync(join(root, "dep-1.0.0.tgz")));
		writeFileSync(join(ws, "packages", "c", "package.json"), JSON.stringify({ name: "@acme/c", version: "1.0.0", dependencies: { dep: "file:./dep-1.0.0.tgz" } }));
		for (const name of ["a", "b", "c"]) writeFileSync(join(ws, "packages", name, "index.ts"), "export default function () {}\n");
		sh("npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"], ws);
		wsV1 = commitAll(ws, "ws 1");
		writeFileSync(join(ws, "packages", "b", "index.ts"), "export default function () { /* 2 */ }\n");
		wsV2 = commitAll(ws, "ws 2");

		// A pnpm-style monorepo: no npm workspaces, devDependencies npm cannot parse.
		const pn = makeRepo("acme/pnpm-mono");
		mkdirSync(join(pn, "packages", "p"), { recursive: true });
		writeFileSync(join(pn, "package.json"), JSON.stringify({ name: "pnpm-mono", private: true }));
		writeFileSync(join(pn, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
		writeFileSync(join(pn, "packages", "p", "dep-1.0.0.tgz"), readFileSync(join(root, "dep-1.0.0.tgz")));
		writeFileSync(
			join(pn, "packages", "p", "package.json"),
			JSON.stringify({
				name: "p",
				version: "1.0.0",
				pi: { extensions: ["./index.ts"] },
				dependencies: { dep: "file:./dep-1.0.0.tgz" },
				devDependencies: { vitest: "catalog:" },
				scripts: { postinstall: "node -e \"require('fs').writeFileSync('root-built.txt','x')\"" },
			}),
		);
		writeFileSync(join(pn, "packages", "p", "index.ts"), "export default function () {}\n");
		pnpmV1 = commitAll(pn, "pnpm 1");

		// A leftover 0.2 checkout and its settings entry, to be migrated away.
		const old = join(agentDir, "pi-lockfile", "git", HOST, "acme", "ws-mono");
		mkdirSync(join(old, ".git"), { recursive: true });
		const s = settings();
		s.packages.push(`./pi-lockfile/git/${HOST}/acme/ws-mono/packages/a`);
		writeFileSync(settingsPath, JSON.stringify(s, null, 2));
	});

	it("checks out each pinned commit as a worktree of one bare clone and points pi into it", async () => {
		writeLockfile([
			{ source: `git:${HOST}/acme/ws-mono@${wsV1}`, path: "packages/a" },
			{ source: `git:${HOST}/acme/ws-mono@${wsV1}`, path: "packages/b", skills: [] },
			{ source: `git:${HOST}/acme/pnpm-mono@${pnpmV1}`, path: "packages/p", allowBuilds: ["dep"] },
		]);
		const dry = await run({ dryRun: true });
		assert.deepEqual(dry.packages.map((p) => [p.status, p.paths]), [
			["would-update", ["packages/a", "packages/b"]],
			["would-update", ["packages/p"]],
		]);

		const r = await run();
		assert.deepEqual(r.packages.map((p) => p.status), ["updated", "updated"], JSON.stringify(r.packages));
		assert.deepEqual(storeEntries(), [
			storeSource("acme/ws-mono", wsV1, "packages/a"),
			{ source: storeSource("acme/ws-mono", wsV1, "packages/b"), skills: [] },
			storeSource("acme/pnpm-mono", pnpmV1, "packages/p"),
		]);
		assert.ok(r.removed.some((x) => x.source === `./pi-lockfile/git/${HOST}/acme/ws-mono/packages/a` && x.kind === "store"), "0.2 entry removed");
		assert.equal(existsSync(join(agentDir, "pi-lockfile", "git", HOST, "acme", "ws-mono")), false, "0.2 checkout removed");

		const ws = wt("acme/ws-mono", wsV1);
		assert.equal(sh("git", ["rev-parse", "HEAD"], ws), wsV1);
		assert.equal(sh("git", ["rev-parse", "--is-bare-repository"], bare("acme/ws-mono")), "true");
		assert.equal(existsSync(join(agentDir, "git", HOST, "acme", "ws-mono")), false, "not in pi's own git directory");
		assert.equal(readFileSync(join(ws, "node_modules", "@acme", "c", "index.ts"), "utf-8"), "export default function () {}\n", "sibling linked from the worktree");
		assert.ok(existsSync(join(ws, "node_modules", "dep", "index.js")), "the sibling's dependency installed");
		assert.equal(existsSync(join(ws, "node_modules", "dep", "built.txt")), false, "its install script did not run");

		const pn = wt("acme/pnpm-mono", pnpmV1);
		assert.ok(existsSync(join(pn, "packages", "p", "node_modules", "dep", "index.js")), "dependencies only, despite catalog: devDependencies");
		assert.ok(existsSync(join(pn, "packages", "p", "node_modules", "dep", "built.txt")), "allowed build ran");
		assert.equal(existsSync(join(pn, "packages", "p", "root-built.txt")), false, "package's own script did not run");
		assert.equal(existsSync(join(pn, ".pi-lockfile-deps")), false, "work directory removed");

		const state = readState(agentDir);
		assert.deepEqual(state?.packages.map((p) => p.path), ["packages/a", "packages/b", "packages/p"]);
	});

	it("verifies without changes on a second run", async () => {
		const r = await run();
		assert.deepEqual(r.packages.map((p) => p.status), ["verified", "verified"]);
		assert.equal(r.settingsChanged, false);
	});

	it("restores a modified worktree", async () => {
		const ws = wt("acme/ws-mono", wsV1);
		writeFileSync(join(ws, "packages", "a", "index.ts"), "evil();\n");
		const r = await run();
		assert.equal(r.packages[0]?.status, "updated");
		assert.equal(readFileSync(join(ws, "packages", "a", "index.ts"), "utf-8"), "export default function () {}\n");
	});

	it("pins packages of one monorepo at different commits, each in its own worktree", async () => {
		writeLockfile([
			{ source: `git:${HOST}/acme/ws-mono@${wsV1}`, path: "packages/a" },
			{ source: `git:${HOST}/acme/ws-mono@${wsV2}`, path: "packages/b" },
			{ source: `git:${HOST}/acme/pnpm-mono@${pnpmV1}`, path: "packages/p", allowBuilds: ["dep"] },
		]);
		const r = await run();
		assert.deepEqual(r.packages.map((p) => [p.status, p.paths]), [
			["verified", ["packages/a"]],
			["updated", ["packages/b"]],
			["verified", ["packages/p"]],
		]);
		assert.deepEqual(storeEntries().slice(0, 2), [storeSource("acme/ws-mono", wsV1, "packages/a"), storeSource("acme/ws-mono", wsV2, "packages/b")]);
		assert.equal(sh("git", ["rev-parse", "HEAD"], wt("acme/ws-mono", wsV2)), wsV2);
		assert.equal(readFileSync(join(wt("acme/ws-mono", wsV1), "packages", "b", "index.ts"), "utf-8"), "export default function () {}\n", "the other worktree is untouched");
		assert.equal(worktrees("acme/ws-mono").length, 2);
	});

	it("removes a worktree once nothing is pinned at its commit", async () => {
		writeLockfile([
			{ source: `git:${HOST}/acme/ws-mono@${wsV2}`, path: "packages/a" },
			{ source: `git:${HOST}/acme/ws-mono@${wsV2}`, path: "packages/b" },
			{ source: `git:${HOST}/acme/pnpm-mono@${pnpmV1}`, path: "packages/p", allowBuilds: ["dep"] },
		]);
		const r = await run();
		assert.deepEqual(r.packages.map((p) => [p.status, p.paths]), [
			["verified", ["packages/a", "packages/b"]],
			["verified", ["packages/p"]],
		]);
		assert.equal(existsSync(wt("acme/ws-mono", wsV1)), false, "old worktree deleted");
		assert.equal(worktrees("acme/ws-mono").length, 1, "and pruned");
	});

	it("keeps the last good worktree when an update fails", async () => {
		writeLockfile([
			{ source: `git:${HOST}/acme/ws-mono@${wsV2}`, path: "packages/a" },
			{ source: `git:${HOST}/acme/ws-mono@${wsV2}`, path: "packages/b" },
			{ source: `git:${HOST}/acme/pnpm-mono@${"c".repeat(40)}`, path: "packages/p" },
		]);
		const r = await run();
		assert.deepEqual(r.packages.map((p) => p.status), ["verified", "failed"]);
		assert.ok(settings().packages.includes(storeSource("acme/pnpm-mono", pnpmV1, "packages/p")), "old entry kept");
		assert.equal(sh("git", ["rev-parse", "HEAD"], wt("acme/pnpm-mono", pnpmV1)), pnpmV1, "its worktree kept");
	});

	it("flags a project that installs the whole of a repository the lockfiles use by path", () => {
		const project = join(root, "project-mono");
		mkdirSync(join(project, ".pi"), { recursive: true });
		writeFileSync(join(project, ".pi", "settings.json"), JSON.stringify({ packages: [`git:${HOST}/acme/ws-mono@${wsV2}`] }));
		assert.deepEqual(checkProject(project, readState(agentDir)).map((f) => f.problem), ["lockfiles pin only packages inside this repository"]);
	});

	it("removes a monorepo's worktrees and bare clone once no lockfile names it", async () => {
		writeLockfile([{ source: `git:${HOST}/acme/pnpm-mono@${pnpmV1}`, path: "packages/p", allowBuilds: ["dep"] }]);
		const r = await run();
		assert.deepEqual(r.removed.map((x) => x.kind), ["store", "store"]);
		assert.equal(existsSync(wt("acme/ws-mono", wsV2)), false, "worktree deleted");
		assert.equal(existsSync(bare("acme/ws-mono")), false, "bare clone deleted");
		assert.ok(existsSync(bare("acme/pnpm-mono")), "the other stays");
		writeLockfile([]);
		await run();
		assert.equal(existsSync(join(agentDir, "pi-lockfile", "git", HOST)), false, "empty parents pruned");
		assert.equal(existsSync(join(agentDir, "pi-lockfile", "repos", HOST)), false, "empty parents pruned");
		assert.deepEqual(storeEntries(), []);
	});
});

describe("shared links between locked packages", () => {
	const links = join(agentDir, "node_modules");
	const checkout = (repo: string) => join(agentDir, "git", HOST, ...repo.split("/"));
	const wt = (repo: string, commit: string) => join(agentDir, "pi-lockfile", "git", HOST, ...`${repo}@${commit.slice(0, 12)}`.split("/"));
	/** What `import "<name>"` from a file in `dir` resolves to, as pi's loader (Node resolution) finds it; in a fresh process, since Node caches lookups. */
	const resolveFrom = (dir: string, name: string) => {
		const script = "try { console.log(require('node:module').createRequire(process.argv[1]).resolve(process.argv[2])) } catch { console.log('') }";
		return sh(process.execPath, ["-e", script, join(dir, "index.js"), name]) || undefined;
	};
	let permV1 = "";
	let permV2 = "";
	let companionV1 = "";
	let monoV1 = "";

	before(() => {
		writeFileSync(join(agentDir, "pi-lockfile.json"), JSON.stringify({ lockfiles: [lockfilePath] }));
		// A package others build on, and a companion that declares it only as a peer.
		const perm = makeRepo("acme/perm");
		writeFileSync(join(perm, "package.json"), JSON.stringify({ name: "@acme/perm", version: "1.0.0", main: "index.js", pi: { extensions: ["./index.js"] } }));
		writeFileSync(join(perm, "index.js"), "module.exports = 1;\n");
		permV1 = commitAll(perm, "perm 1");
		writeFileSync(join(perm, "index.js"), "module.exports = 2;\n");
		permV2 = commitAll(perm, "perm 2");
		const companion = makeRepo("acme/companion");
		writeFileSync(join(companion, "package.json"), JSON.stringify({ name: "companion", version: "1.0.0", peerDependencies: { "@acme/perm": "*" } }));
		writeFileSync(join(companion, "index.js"), "require('@acme/perm');\n");
		companionV1 = commitAll(companion, "companion 1");
		// A monorepo whose package is locked by path, and a whole repo that reuses its name.
		const mono = makeRepo("acme/links-mono");
		mkdirSync(join(mono, "packages", "q"), { recursive: true });
		writeFileSync(join(mono, "package.json"), JSON.stringify({ name: "links-mono", private: true }));
		writeFileSync(join(mono, "packages", "q", "package.json"), JSON.stringify({ name: "q", version: "1.0.0", main: "index.js" }));
		writeFileSync(join(mono, "packages", "q", "index.js"), "module.exports = 'q';\n");
		monoV1 = commitAll(mono, "mono 1");
		const twin = makeRepo("acme/twin");
		writeFileSync(join(twin, "package.json"), JSON.stringify({ name: "@acme/perm", version: "9.0.0" }));
		commitAll(twin, "twin 1");
	});

	it("links each locked package by name, so a peer resolves to its pinned checkout", async () => {
		writeLockfile([
			{ source: `git:${HOST}/acme/perm@${permV1}` },
			{ source: `git:${HOST}/acme/companion@${companionV1}` },
			{ source: `git:${HOST}/acme/links-mono@${monoV1}`, path: "packages/q" },
		]);
		const dry = await run({ dryRun: true });
		assert.deepEqual(dry.links.linked.map((l) => l.name), [], "a dry run links only checkouts that exist");
		assert.equal(existsSync(links), false, "and creates nothing");

		const r = await run();
		assert.deepEqual(r.links.linked, [
			{ name: "@acme/perm", target: `git/${HOST}/acme/perm` },
			{ name: "companion", target: `git/${HOST}/acme/companion` },
			{ name: "q", target: `pi-lockfile/git/${HOST}/acme/links-mono@${monoV1.slice(0, 12)}/packages/q` },
		]);
		assert.ok(lstatSync(join(links, "@acme", "perm")).isSymbolicLink());
		assert.equal(resolveFrom(checkout("acme/companion"), "@acme/perm"), join(realpathSync(checkout("acme/perm")), "index.js"));
		assert.equal(resolveFrom(checkout("acme/companion"), "q"), join(realpathSync(wt("acme/links-mono", monoV1)), "packages", "q", "index.js"));
		assert.equal(resolveFrom(join(wt("acme/links-mono", monoV1), "packages", "q"), "@acme/perm"), join(realpathSync(checkout("acme/perm")), "index.js"), "from a worktree too");

		const again = await run();
		assert.deepEqual(again.links, { linked: [], unlinked: [] }, "nothing to do on the next sync");
	});

	it("leaves entries it does not own alone", async () => {
		mkdirSync(join(links, "companion-x"), { recursive: true });
		symlinkSync(join(root, "elsewhere"), join(links, "foreign"));
		rmSync(join(links, "companion"));
		mkdirSync(join(links, "companion"));
		const r = await run();
		assert.deepEqual(r.links, { linked: [], unlinked: [] });
		assert.match(r.warnings.join("\n"), /node_modules\/companion exists and is not pi-lockfile's link, so companion is not linked/);
		assert.ok(existsSync(join(links, "companion-x")));
		assert.ok(lstatSync(join(links, "foreign")).isSymbolicLink());
		rmSync(join(links, "companion"), { recursive: true });
		assert.deepEqual((await run()).links.linked.map((l) => l.name), ["companion"], "linked once the name is free");
	});

	it("repoints a link when its package moves to a new pin", async () => {
		writeLockfile([
			{ source: `git:${HOST}/acme/perm@${permV2}` },
			{ source: `git:${HOST}/acme/companion@${companionV1}` },
			{ source: `git:${HOST}/acme/links-mono@${monoV1}`, path: "packages/q" },
		]);
		const r = await run();
		assert.equal(statusOf(r, "acme/perm"), "updated");
		assert.deepEqual(r.links, { linked: [], unlinked: [] }, "a whole repository stays at the same path");
		const loaded = sh(process.execPath, ["-e", "console.log(require('node:module').createRequire(process.argv[1])('@acme/perm'))", join(checkout("acme/companion"), "index.js")]);
		assert.equal(loaded, "2", "the companion loads the new pin");
	});

	it("links neither of two locked packages with the same name", async () => {
		writeLockfile([
			{ source: `git:${HOST}/acme/perm@${permV2}` },
			{ source: `git:${HOST}/acme/companion@${companionV1}` },
			{ source: `git:${HOST}/acme/twin@main`, unpinned: true },
		]);
		const r = await run();
		assert.match(r.warnings.join("\n"), /two locked packages are named @acme\/perm \(git\/example.test\/acme\/perm, git\/example.test\/acme\/twin\)/);
		assert.deepEqual(r.links.unlinked, [
			{ name: "@acme/perm", reason: "no longer locked" },
			{ name: "q", reason: "no longer locked" },
		]);
		assert.equal(existsSync(join(links, "@acme")), false, "empty scope directory removed");
		assert.equal(resolveFrom(checkout("acme/companion"), "@acme/perm"), undefined);
	});

	it("removes dangling links and the directory once nothing is locked", async () => {
		writeLockfile([{ source: `git:${HOST}/acme/companion@${companionV1}` }]);
		mkdirSync(join(links, "@gone"), { recursive: true });
		symlinkSync(join("..", "..", "git", HOST, "acme", "removed-long-ago"), join(links, "@gone", "pkg"));
		const r = await run();
		assert.deepEqual(r.links.unlinked, [{ name: "@gone/pkg", reason: "dangling" }]);
		assert.equal(existsSync(join(links, "@gone")), false);
		rmSync(join(links, "companion-x"), { recursive: true });
		rmSync(join(links, "foreign"));
		writeLockfile([]);
		const last = await run();
		assert.deepEqual(last.links.unlinked, [{ name: "companion", reason: "no longer locked" }]);
		assert.equal(existsSync(links), false, "empty links directory removed");
	});
});
