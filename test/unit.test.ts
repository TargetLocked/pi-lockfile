import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { resolveNpmCommand } from "../src/deps.ts";
import { isLinkableName, planLinks } from "../src/links.ts";
import { addWorktree, headOf, replaceWorktree } from "../src/git.ts";
import { mergeLockfiles, parseLockfile, toSettingsEntry } from "../src/lockfile.ts";
import { planNpmCommand, planPackages, withFileLock } from "../src/settings.ts";
import { checkoutPathOf, classifySettingsSource, parseGitSource } from "../src/source.ts";

const SHA1 = "a".repeat(40);
const SHA2 = "b".repeat(40);

describe("parseGitSource", () => {
	it("accepts the canonical form", () => {
		assert.deepEqual(parseGitSource(`git:github.com/acme/pi-tools@${SHA1}`), {
			raw: `git:github.com/acme/pi-tools@${SHA1}`,
			host: "github.com",
			path: "acme/pi-tools",
			ref: SHA1,
		});
		const nested = parseGitSource("git:gitlab.com/group/sub/repo@main");
		assert.equal(typeof nested === "object" && nested.path, "group/sub/repo");
	});
	for (const bad of [
		"npm:pi-tools@1.0.0",
		"https://github.com/acme/pi-tools",
		"git:git@github.com:acme/pi-tools",
		"git:https://github.com/acme/pi-tools",
		"git:github.com/acme",
		"git:github.com/acme/pi-tools.git",
		"git:github.com/acme/../x",
		"git:localhost/acme/x",
		"git:github.com/acme/x@",
		"git:github.com/acme/x@-rf",
		" git:github.com/acme/x",
	]) {
		it(`rejects ${JSON.stringify(bad)}`, () => assert.equal(typeof parseGitSource(bad), "string"));
	}
	it("computes the same checkout path as pi", () => {
		const s = parseGitSource(`git:github.com/acme/pi-tools@${SHA1}`);
		assert.ok(typeof s === "object");
		assert.equal(checkoutPathOf("/home/u/.pi/agent", s), "/home/u/.pi/agent/git/github.com/acme/pi-tools");
	});
});

describe("classifySettingsSource", () => {
	it("tells local, npm and git apart like pi", () => {
		assert.deepEqual(classifySettingsSource("./ext"), { kind: "local" });
		assert.deepEqual(classifySettingsSource("/abs/ext"), { kind: "local" });
		assert.deepEqual(classifySettingsSource("~/ext"), { kind: "local" });
		assert.deepEqual(classifySettingsSource("npm:@scope/pkg@1.2.3"), { kind: "npm", name: "@scope/pkg" });
		assert.deepEqual(classifySettingsSource("npm:pkg"), { kind: "npm", name: "pkg" });
		assert.deepEqual(classifySettingsSource("git:github.com/a/b@v1"), { kind: "git", identity: "github.com/a/b", ref: "v1" });
		assert.deepEqual(classifySettingsSource("https://github.com/a/b.git"), { kind: "git", identity: "github.com/a/b", ref: undefined });
		assert.deepEqual(classifySettingsSource("git:git@github.com:a/b@main"), { kind: "git", identity: "github.com/a/b", ref: "main" });
		assert.deepEqual(classifySettingsSource("some-dir"), { kind: "local" });
	});
});

describe("parseLockfile", () => {
	const lockfile = (packages: unknown[]) => ({ lockfileVersion: 1, packages });

	it("requires a full commit unless unpinned", () => {
		assert.throws(() => parseLockfile(lockfile([{ source: "git:github.com/a/b@main" }]), "l"), /must pin a full commit SHA/);
		assert.throws(() => parseLockfile(lockfile([{ source: "git:github.com/a/b@abc123" }]), "l"), /must pin a full commit SHA/);
		const ok = parseLockfile(lockfile([{ source: "git:github.com/a/b@main", unpinned: true }, { source: "git:github.com/a/c", unpinned: true }]), "l");
		assert.equal(ok.entries.length, 2);
		assert.throws(() => parseLockfile(lockfile([{ source: `git:github.com/a/b@${SHA1}`, unpinned: true }]), "l"), /not needed/);
	});

	it("reports every problem at once", () => {
		const err = (() => {
			try {
				parseLockfile(lockfile([{ source: "npm:x@1.0.0" }, { source: `git:github.com/a/b@${SHA1}`, extra: 1 }, { source: `git:github.com/a/b@${SHA2}` }]), "l");
			} catch (e) {
				return (e as Error).message;
			}
		})();
		assert.match(err!, /only git: sources/);
		assert.match(err!, /unknown key "extra"/);
		assert.match(err!, /appears more than once/);
	});

	it("rejects other versions and bad allowBuilds", () => {
		assert.throws(() => parseLockfile({ lockfileVersion: 2, packages: [] }, "l"), /unsupported lockfileVersion/);
		assert.throws(() => parseLockfile(lockfile([{ source: `git:github.com/a/b@${SHA1}`, allowBuilds: ["../x"] }]), "l"), /not an npm package name/);
	});

	it("turns entries into pi settings entries", () => {
		const { entries } = parseLockfile(lockfile([{ source: `git:github.com/a/b@${SHA1}` }, { source: `git:github.com/a/c@${SHA1}`, skills: [], allowBuilds: ["esbuild"], note: "x" }]), "l");
		assert.equal(toSettingsEntry(entries[0]!), `git:github.com/a/b@${SHA1}`);
		assert.deepEqual(toSettingsEntry(entries[1]!), { source: `git:github.com/a/c@${SHA1}`, skills: [] });
	});

	it("accepts packages inside a monorepo by path, and points pi into pi-lockfile's checkout", () => {
		const { entries } = parseLockfile(
			lockfile([
				{ source: `git:github.com/a/mono@${SHA1}`, path: "packages/x" },
				{ source: `git:github.com/a/mono@${SHA1}`, path: "packages/y", extensions: ["src/index.ts"] },
			]),
			"l",
		);
		assert.equal(toSettingsEntry(entries[0]!, SHA1), "./pi-lockfile/git/github.com/a/mono@aaaaaaaaaaaa/packages/x");
		assert.deepEqual(toSettingsEntry(entries[1]!, SHA1), { source: "./pi-lockfile/git/github.com/a/mono@aaaaaaaaaaaa/packages/y", extensions: ["src/index.ts"] });
		assert.throws(() => toSettingsEntry(entries[0]!), /no commit/);
	});

	for (const bad of ["", "/abs", "../up", "a/../b", "a//b", "a/", "./a", ".git/x", "a\\b", 3]) {
		it(`rejects path ${JSON.stringify(bad)}`, () => {
			assert.throws(() => parseLockfile(lockfile([{ source: `git:github.com/a/mono@${SHA1}`, path: bad }]), "l"), /"path"/);
		});
	}

	it("pins each package of a monorepo on its own, but a repository is whole or by path, not both", () => {
		const { entries } = parseLockfile(
			lockfile([
				{ source: `git:github.com/a/mono@${SHA1}`, path: "packages/x" },
				{ source: `git:github.com/a/mono@${SHA2}`, path: "packages/y" },
			]),
			"l",
		);
		assert.equal(entries.length, 2);
		assert.throws(
			() => parseLockfile(lockfile([{ source: `git:github.com/a/mono@${SHA1}` }, { source: `git:github.com/a/mono@${SHA1}`, path: "packages/x" }]), "l"),
			/both whole and by "path"/,
		);
		assert.throws(
			() =>
				parseLockfile(
					lockfile([
						{ source: `git:github.com/a/mono@${SHA1}`, path: "packages/x" },
						{ source: `git:github.com/a/mono@${SHA1}`, path: "packages/x", skills: [] },
					]),
					"l",
				),
			/github.com\/a\/mono\/\/packages\/x appears more than once/,
		);
	});
});

describe("mergeLockfiles", () => {
	const l = (origin: string, packages: unknown[]) => parseLockfile({ lockfileVersion: 1, packages }, origin);
	it("unions lockfiles and accepts identical duplicates", () => {
		const merged = mergeLockfiles([
			l("base", [{ source: `git:github.com/a/b@${SHA1}` }]),
			l("laptop", [{ source: `git:github.com/a/b@${SHA1}` }, { source: `git:github.com/a/c@${SHA1}` }]),
		]);
		assert.deepEqual(merged.map((e) => e.source.raw), [`git:github.com/a/b@${SHA1}`, `git:github.com/a/c@${SHA1}`]);
	});
	it("refuses lockfiles that disagree", () => {
		assert.throws(
			() => mergeLockfiles([l("base", [{ source: `git:github.com/a/b@${SHA1}` }]), l("laptop", [{ source: `git:github.com/a/b@${SHA2}` }])]),
			/lockfiles disagree.*base has .*laptop has/s,
		);
		assert.throws(
			() => mergeLockfiles([l("base", [{ source: `git:github.com/a/b@${SHA1}` }]), l("laptop", [{ source: `git:github.com/a/b@${SHA1}`, skills: [] }])]),
			/lockfiles disagree/,
		);
	});
	it("unions the packages of a monorepo across lockfiles", () => {
		const merged = mergeLockfiles([
			l("base", [{ source: `git:github.com/a/mono@${SHA1}`, path: "packages/x" }]),
			l("laptop", [{ source: `git:github.com/a/mono@${SHA1}`, path: "packages/y" }]),
		]);
		assert.deepEqual(merged.map((e) => e.path), ["packages/x", "packages/y"]);
		assert.equal(
			mergeLockfiles([
				l("base", [{ source: `git:github.com/a/mono@${SHA1}`, path: "packages/x" }]),
				l("laptop", [{ source: `git:github.com/a/mono@${SHA2}`, path: "packages/y" }]),
			]).length,
			2,
			"different commits for different packages",
		);
		assert.throws(
			() =>
				mergeLockfiles([
					l("base", [{ source: `git:github.com/a/mono@${SHA1}`, path: "packages/x" }]),
					l("laptop", [{ source: `git:github.com/a/mono@${SHA2}`, path: "packages/x" }]),
				]),
			/lockfiles disagree/,
		);
		assert.throws(
			() => mergeLockfiles([l("base", [{ source: `git:github.com/a/mono@${SHA1}` }]), l("laptop", [{ source: `git:github.com/a/mono@${SHA1}`, path: "packages/y" }])]),
			/both whole and by "path"/,
		);
	});
});

describe("planPackages", () => {
	it("keeps local paths and self, replaces locked entries, removes the rest", () => {
		const plan = planPackages(
			[
				"npm:evil@1.0.0",
				"./dev-ext",
				{ source: "git:github.com/a/b@old", skills: ["x"] },
				"git:github.com/a/gone@v1",
				"git:github.com/me/pi-lockfile@abc",
				"/abs/other",
			],
			[{ identity: "github.com/a/b", entry: `git:github.com/a/b@${SHA1}` }],
			"github.com/me/pi-lockfile",
		);
		assert.deepEqual(plan.next, ["git:github.com/me/pi-lockfile@abc", `git:github.com/a/b@${SHA1}`, "./dev-ext", "/abs/other"]);
		assert.deepEqual(plan.removed.map((r) => [r.kind, r.identity]), [
			["npm", "evil"],
			["git", "github.com/a/gone"],
		]);
		assert.equal(plan.keptSelf, "git:github.com/me/pi-lockfile@abc");
	});
	it("puts self first when a lockfile includes it", () => {
		const plan = planPackages(
			[],
			[
				{ identity: "github.com/a/b", entry: "git:github.com/a/b@1" },
				{ identity: "github.com/me/pi-lockfile", entry: "git:github.com/me/pi-lockfile@2" },
			],
			"github.com/me/pi-lockfile",
		);
		assert.deepEqual(plan.next, ["git:github.com/me/pi-lockfile@2", "git:github.com/a/b@1"]);
	});
	it("owns local paths into the store, and only those", () => {
		const store = "./pi-lockfile/git/github.com/a/mono";
		const keyOf = (s: string) => (s.startsWith("./pi-lockfile/git/") ? `github.com/a/mono//${s.slice(store.length + 1)}` : undefined);
		const plan = planPackages(
			[`${store}/packages/x`, `${store}/packages/gone`, "./dev-ext"],
			[{ identity: "github.com/a/mono//packages/x", entry: { source: `${store}/packages/x`, skills: [] } }],
			undefined,
			keyOf,
		);
		assert.deepEqual(plan.next, [{ source: `${store}/packages/x`, skills: [] }, "./dev-ext"]);
		assert.deepEqual(plan.removed.map((r) => [r.kind, r.identity]), [["store", "github.com/a/mono//packages/gone"]]);
		assert.deepEqual(plan.keptLocal, ["./dev-ext"]);
	});
});

describe("planNpmCommand", () => {
	it("adds --ignore-scripts right after the package manager", () => {
		assert.deepEqual(planNpmCommand(undefined).next, ["npm", "--ignore-scripts"]);
		assert.deepEqual(planNpmCommand(["mise", "exec", "node@22", "--", "npm"]).next, ["mise", "exec", "node@22", "--", "npm", "--ignore-scripts"]);
		assert.deepEqual(planNpmCommand(["pnpm"]).next, ["pnpm", "--ignore-scripts"]);
		assert.deepEqual(planNpmCommand(["npm", "--ignore-scripts"]), {});
		assert.match(planNpmCommand(["bun"]).warning!, /cannot add/);
		assert.match(planNpmCommand("npm").warning!, /malformed/);
	});
	it("matches pi's reading of npmCommand", () => {
		assert.equal(resolveNpmCommand(undefined).name, "npm");
		assert.equal(resolveNpmCommand(["mise", "exec", "node@22", "--", "pnpm"]).name, "pnpm");
		assert.throws(() => resolveNpmCommand(["yarn"]), /does not name/);
	});
});

describe("withFileLock", () => {
	it("serializes holders and breaks stale locks", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pl-lock-"));
		const file = join(dir, "settings.json");
		const order: string[] = [];
		await Promise.all([
			withFileLock(file, async () => {
				order.push("a-in");
				await new Promise((r) => setTimeout(r, 60));
				order.push("a-out");
			}),
			(async () => {
				await new Promise((r) => setTimeout(r, 10));
				await withFileLock(file, () => {
					order.push("b");
				});
			})(),
		]);
		assert.deepEqual(order, ["a-in", "a-out", "b"]);

		mkdirSync(`${file}.lock`);
		const old = new Date(Date.now() - 60_000);
		utimesSync(`${file}.lock`, old, old);
		await withFileLock(file, () => order.push("c"));
		assert.equal(order.at(-1), "c");
		rmSync(dir, { recursive: true, force: true });
	});
});

describe("replaceWorktree", () => {
	it("leaves one worktree entry for the path, the one the new checkout uses", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-lockfile-wt-"));
		try {
			const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test" };
			const git = (args: string[], cwd: string) => execFileSync("git", args, { cwd, env, encoding: "utf-8" }).trim();
			const src = join(dir, "src");
			mkdirSync(src);
			git(["init", "-q", "-b", "main"], src);
			writeFileSync(join(src, "f"), "1\n");
			git(["add", "f"], src);
			git(["commit", "-q", "-m", "1"], src);
			const sha = git(["rev-parse", "HEAD"], src);
			const bare = join(dir, "bare.git");
			git(["clone", "-q", "--bare", src, bare], dir);

			// Installed the way sync installs: through a staging worktree, twice at the same path.
			const target = join(dir, "repo@commit");
			const staging = `${target}.lockfile-staging`;
			for (let i = 0; i < 3; i++) {
				await addWorktree(bare, staging, sha);
				await replaceWorktree(bare, staging, target);
				// No prune here: a leftover entry that still names target would be a duplicate,
				// and git's prune keeps only one of the two, by name rather than by which is live.
				assert.equal(readdirSync(join(bare, "worktrees")).length, 1, `after install ${i + 1}`);
				assert.equal(await headOf(target), sha);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("planLinks", () => {
	it("accepts only names npm would publish", () => {
		for (const ok of ["pi-tools", "@gotgenes/pi-permission-system", "a.b_c~d"]) assert.ok(isLinkableName(ok), ok);
		for (const bad of ["", "..", "../x", "@scope/../x", "a/b", "@scope", "Upper", ".hidden", "@s/x/y", 5]) assert.ok(!isLinkableName(bad), String(bad));
	});

	it("links nothing outside the managed checkouts, and warns about names it cannot link", () => {
		const agentDir = mkdtempSync(join(tmpdir(), "pi-lockfile-links-"));
		const pkg = (rel: string, name: string) => {
			const dir = join(agentDir, ...rel.split("/"));
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "package.json"), JSON.stringify({ name }));
			return dir;
		};
		const ok = pkg("git/h/o/ok", "ok");
		const evil = pkg("git/h/o/evil", "../../settings");
		const outside = pkg("my-dev-ext", "mine");
		const plan = planLinks(agentDir, [ok, evil, outside, join(agentDir, "git", "h", "o", "missing")]);
		assert.deepEqual(plan.link, [{ name: "ok", target: ok }]);
		assert.match(plan.warnings.join("\n"), /package name "..\/..\/settings" cannot be linked/);
		rmSync(agentDir, { recursive: true, force: true });
	});
});
