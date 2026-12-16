/**
 * End-to-end sync against throwaway upstream git repos on disk. No network: clones are
 * redirected to file:// URLs and the one dependency is a local tarball.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
	const store = (...p: string[]) => join(agentDir, "pi-lockfile", "git", HOST, ...p);
	const storeSource = (repo: string, path: string) => `./pi-lockfile/git/${HOST}/${repo}/${path}`;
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
	});

	it("checks a monorepo out once and gives pi each package as a local path", async () => {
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
		const pkgs = settings().packages;
		assert.deepEqual(pkgs.slice(0, 3), [
			storeSource("acme/ws-mono", "packages/a"),
			{ source: storeSource("acme/ws-mono", "packages/b"), skills: [] },
			storeSource("acme/pnpm-mono", "packages/p"),
		]);
		assert.ok(!pkgs.some((p: unknown) => typeof p === "string" && p.startsWith("git:")), "whole-repo entries no lockfile names are gone");

		const ws = store("acme", "ws-mono");
		assert.equal(sh("git", ["rev-parse", "HEAD"], ws), wsV1);
		assert.equal(existsSync(join(agentDir, "git", HOST, "acme", "ws-mono")), false, "not in pi's own git directory");
		assert.equal(readFileSync(join(ws, "node_modules", "@acme", "c", "index.ts"), "utf-8"), "export default function () {}\n", "sibling linked from the checkout");
		assert.ok(existsSync(join(ws, "node_modules", "dep", "index.js")), "the sibling's dependency installed");
		assert.equal(existsSync(join(ws, "node_modules", "dep", "built.txt")), false, "its install script did not run");

		const pn = store("acme", "pnpm-mono");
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

	it("moves every package of a monorepo to a new pin together, and drops unlisted ones", async () => {
		writeLockfile([
			{ source: `git:${HOST}/acme/ws-mono@${wsV2}`, path: "packages/a" },
			{ source: `git:${HOST}/acme/pnpm-mono@${pnpmV1}`, path: "packages/p", allowBuilds: ["dep"] },
		]);
		const r = await run();
		assert.deepEqual(r.packages.map((p) => p.status), ["updated", "verified"]);
		assert.equal(sh("git", ["rev-parse", "HEAD"], store("acme", "ws-mono")), wsV2);
		assert.deepEqual(r.removed, [{ source: storeSource("acme/ws-mono", "packages/b"), kind: "store" }]);
		assert.deepEqual(settings().packages.slice(0, 2), [storeSource("acme/ws-mono", "packages/a"), storeSource("acme/pnpm-mono", "packages/p")]);
	});

	it("keeps the last good checkout when a monorepo update fails", async () => {
		writeLockfile([
			{ source: `git:${HOST}/acme/ws-mono@${wsV2}`, path: "packages/a" },
			{ source: `git:${HOST}/acme/pnpm-mono@${"c".repeat(40)}`, path: "packages/p" },
		]);
		const r = await run();
		assert.deepEqual(r.packages.map((p) => p.status), ["verified", "failed"]);
		assert.ok(settings().packages.includes(storeSource("acme/pnpm-mono", "packages/p")), "old entry kept");
		assert.equal(sh("git", ["rev-parse", "HEAD"], store("acme", "pnpm-mono")), pnpmV1, "checkout untouched");
	});

	it("flags a project that installs the whole of a repository the lockfiles use by path", () => {
		const project = join(root, "project-mono");
		mkdirSync(join(project, ".pi"), { recursive: true });
		writeFileSync(join(project, ".pi", "settings.json"), JSON.stringify({ packages: [`git:${HOST}/acme/ws-mono@${wsV2}`] }));
		assert.deepEqual(checkProject(project, readState(agentDir)).map((f) => f.problem), ["lockfiles pin only packages inside this repository"]);
	});

	it("removes a monorepo's checkout once no lockfile names it", async () => {
		writeLockfile([{ source: `git:${HOST}/acme/pnpm-mono@${pnpmV1}`, path: "packages/p", allowBuilds: ["dep"] }]);
		const r = await run();
		assert.deepEqual(r.removed, [{ source: storeSource("acme/ws-mono", "packages/a"), kind: "store" }]);
		assert.equal(existsSync(store("acme", "ws-mono")), false, "checkout deleted");
		assert.ok(existsSync(store("acme", "pnpm-mono")), "the other stays");
		writeLockfile([]);
		await run();
		assert.equal(existsSync(join(agentDir, "pi-lockfile", "git", HOST)), false, "empty parents pruned");
		assert.ok(!settings().packages.some((p: unknown) => typeof p === "string" && p.includes("pi-lockfile/git")));
	});
});
