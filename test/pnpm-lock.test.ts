/**
 * pnpm-lock.yaml → package-lock.json. Offline, except the two tests at the end, which need the
 * npm registry (and pnpm for the round trip): run them with PI_LOCKFILE_NETWORK_TESTS=1.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { installSubdirDependencies, resolveNpmCommand } from "../src/deps.ts";
import { hoist, npmPlanFromSlice, parseYamlDocuments, pnpmInstallPlan, pnpmSlice, readPnpmLock } from "../src/pnpm-lock.ts";

const FIXTURE = join(import.meta.dirname, "fixtures", "pnpm-workspace");
const LOCK = readFileSync(join(FIXTURE, "pnpm-lock.yaml"), "utf-8");
const DEMO = JSON.parse(readFileSync(join(FIXTURE, "packages", "demo", "package.json"), "utf-8"));
const manifestOf = (m: typeof DEMO) => ({ dependencies: m.dependencies, optionalDependencies: m.optionalDependencies });

/** The first document pnpm 11+ writes before the project's lockfile. */
const ENV_DOC = `---
lockfileVersion: '9.0'

importers:

  .:
    configDependencies: {}
    packageManagerDependencies:
      pnpm:
        specifier: 12.21.0
        version: 12.21.0

packages:

  pnpm@12.21.0:
    resolution: {integrity: sha512-AAAA}
    hasBin: true

snapshots:

  pnpm@12.21.0: {}

---
`;

const temps: string[] = [];
const temp = () => {
	const d = mkdtempSync(join(tmpdir(), "pi-lockfile-pnpm-"));
	temps.push(d);
	return d;
};
after(() => {
	for (const d of temps) rmSync(d, { recursive: true, force: true });
});

describe("parseYamlDocuments", () => {
	it("reads the constructs pnpm writes", () => {
		const [doc] = parseYamlDocuments(
			[
				"lockfileVersion: '9.0'",
				"",
				"top:",
				"  '@scope/pkg@1.0.0':",
				"    resolution: {integrity: sha512-x/y+z==, tarball: https://example.com/a.tgz}",
				"    cpu: [arm64, x64]",
				"    engines: {node: '>=8'}",
				"    deprecated: |-",
				"      line one",
				"",
				"      line three",
				"    hasBin: true",
				"  plain@1.0.0(peer@2.0.0(deep@3.0.0)): {}",
				"  list:",
				"    - a",
				"    - '@b/c'",
				'  quoted: "tab\\tand \\u00e9"',
				"  empty: []",
			].join("\n"),
		);
		assert.deepEqual(doc, {
			lockfileVersion: "9.0",
			top: {
				"@scope/pkg@1.0.0": {
					resolution: { integrity: "sha512-x/y+z==", tarball: "https://example.com/a.tgz" },
					cpu: ["arm64", "x64"],
					engines: { node: ">=8" },
					deprecated: "line one\n\nline three",
					hasBin: true,
				},
				"plain@1.0.0(peer@2.0.0(deep@3.0.0))": {},
				list: ["a", "@b/c"],
				quoted: "tab\tand é",
				empty: [],
			},
		});
	});
	it("splits documents", () => {
		const docs = parseYamlDocuments("---\na: 1\n---\nb: 2\n");
		assert.deepEqual(docs, [{ a: "1" }, { b: "2" }]);
	});
	for (const [name, text] of [
		["anchors", "a: &x 1\nb: *x\n"],
		["tabs", "a:\n\tb: 1\n"],
		["duplicate keys", "a: 1\na: 2\n"],
		["multi-line flow", "a: {b: 1,\n  c: 2}\n"],
		["bad indentation", "a:\n    b: 1\n  c: 2\n"],
	]) {
		it(`rejects ${name}`, () => assert.throws(() => parseYamlDocuments(text!)));
	}
});

describe("pnpmSlice", () => {
	const lock = readPnpmLock(LOCK);
	const slice = pnpmSlice(lock, "packages/demo", manifestOf(DEMO));

	it("takes exactly the package's runtime closure, with checksums", () => {
		assert.deepEqual(Object.keys(slice.packages).sort(), ["@types/ms@2.1.0", "debug@2.6.9", "fsevents@2.3.3", "ms@2.0.0", "ms@2.1.3", "use-sync-external-store@1.5.0"]);
		assert.equal(slice.packages["ms@2.1.3"]!.integrity, "sha512-6FlzubTLZG3J2a/NVCAleEhjzq5oxgHyaCU9yYXvcLsvoVaHJq/s5xXI6/XXP6tz7R9xAOtHnSO/tXtF3WRTlA==");
		assert.deepEqual(slice.dependencies, {
			"@types/ms": "@types/ms@2.1.0",
			debug: "debug@2.6.9",
			ms: "ms@2.1.3",
			"old-ms": "ms@2.0.0",
			"use-sync-external-store": "use-sync-external-store@1.5.0",
		});
	});
	it("leaves out resolved peers, devDependencies and other packages", () => {
		for (const id of ["react@19.3.1", "typescript@5.9.3", "chalk@4.1.2"]) assert.ok(!slice.packages[id], id);
		assert.deepEqual(slice.packages["use-sync-external-store@1.5.0"]!.dependencies, {});
	});
	it("marks what only optional dependencies reach, with its platforms", () => {
		assert.equal(slice.packages["fsevents@2.3.3"]!.optional, true);
		assert.deepEqual(slice.packages["fsevents@2.3.3"]!.os, ["darwin"]);
		assert.equal(slice.packages["debug@2.6.9"]!.optional, false);
	});
	it("reads the project's document of a pnpm 11+ lockfile", () => {
		assert.deepEqual(pnpmSlice(readPnpmLock(ENV_DOC + LOCK), "packages/demo", manifestOf(DEMO)), slice);
	});

	const refuse = (name: string, run: () => unknown, message: RegExp) => it(`refuses ${name}`, () => assert.throws(run, message));
	refuse("an importer that is out of date with package.json", () => pnpmSlice(lock, "packages/demo", manifestOf({ ...DEMO, dependencies: { ...DEMO.dependencies, debug: "2.6.8" } })), /out of date: debug/);
	refuse("a dependency missing from the lockfile", () => pnpmSlice(lock, "packages/demo", manifestOf({ ...DEMO, dependencies: { ...DEMO.dependencies, chalk: "4.1.2" } })), /chalk is in package.json but not in the lockfile/);
	refuse("a dependency missing from package.json", () => pnpmSlice(lock, "packages/demo", manifestOf({ ...DEMO, optionalDependencies: {} })), /fsevents is in the lockfile but not in package.json/);
	refuse("a package the lockfile does not know", () => pnpmSlice(lock, "packages/nope", {}), /no importer packages\/nope/);
	refuse(
		"a workspace sibling",
		() =>
			pnpmSlice(
				readPnpmLock(
					LOCK.replace(
						"    devDependencies:\n      other:\n        specifier: workspace:*\n        version: link:../other\n",
						"      other:\n        specifier: workspace:*\n        version: link:../other\n    devDependencies:\n",
					),
				),
				"packages/demo",
				manifestOf({ ...DEMO, dependencies: { ...DEMO.dependencies, other: "workspace:*" } }),
			),
		/other is link:\.\.\/other, a local or workspace package/,
	);
	refuse(
		"a tarball dependency",
		() => pnpmSlice(readPnpmLock(LOCK.replace("debug@2.6.9:\n    resolution: {integrity:", "debug@2.6.9:\n    resolution: {tarball: https://example.com/debug.tgz, integrity:")), "packages/demo", manifestOf(DEMO)),
		/debug@2.6.9 resolves to https:\/\/example.com\/debug.tgz/,
	);
	refuse(
		"a git dependency",
		() => pnpmSlice(readPnpmLock(LOCK.replace(/debug@2\.6\.9:\n {4}resolution: \{[^}]*\}/, "debug@2.6.9:\n    resolution: {type: git, repo: https://example.com/debug.git, commit: abc}")), "packages/demo", manifestOf(DEMO)),
		/a git source/,
	);
	refuse(
		"a patched dependency",
		() => pnpmSlice(readPnpmLock(`${LOCK}\npatchedDependencies:\n  debug: patches/debug.patch\n`), "packages/demo", manifestOf(DEMO)),
		/patched/,
	);
	refuse("a checksum-less package", () => pnpmSlice(readPnpmLock(LOCK.replace(/(ms@2\.1\.3:\n {4}resolution: )\{[^}]*\}/, "$1{}")), "packages/demo", manifestOf(DEMO)), /no integrity/);
	refuse("lockfile 6.0", () => readPnpmLock(LOCK.replace("lockfileVersion: '9.0'", "lockfileVersion: '6.0'")), /only 9\.x/);
});

describe("npm lockfile", () => {
	const plan = npmPlanFromSlice(pnpmSlice(readPnpmLock(LOCK), "packages/demo", manifestOf(DEMO)));
	const pkgs = plan.packageLock.packages as Record<string, Record<string, unknown>>;

	it("hoists, nests a conflicting version under its dependent, and writes aliases", () => {
		assert.deepEqual(Object.keys(pkgs).sort(), [
			"",
			"node_modules/@types/ms",
			"node_modules/debug",
			"node_modules/debug/node_modules/ms",
			"node_modules/fsevents",
			"node_modules/ms",
			"node_modules/old-ms",
			"node_modules/use-sync-external-store",
		]);
		assert.equal(pkgs["node_modules/ms"]!.version, "2.1.3");
		assert.equal(pkgs["node_modules/debug/node_modules/ms"]!.version, "2.0.0");
		assert.deepEqual(pkgs["node_modules/old-ms"], {
			name: "ms",
			version: "2.0.0",
			resolved: "https://registry.npmjs.org/ms/-/ms-2.0.0.tgz",
			integrity: "sha512-Tpp60P6IUJDTuOq/5Z8cdskzJujfwqfOTkrwIwj7IRISpnkJnT6SyJ4PCPnGMoFjC9ddhal5KVIYtAt97ix05A==",
		});
		assert.equal(pkgs["node_modules/@types/ms"]!.resolved, "https://registry.npmjs.org/@types/ms/-/ms-2.1.0.tgz");
		assert.deepEqual(pkgs["node_modules/fsevents"]!.os, ["darwin"]);
		assert.equal(pkgs["node_modules/fsevents"]!.optional, true);
	});
	it("pins the root to exact versions, so catalog: specifiers never reach npm", () => {
		assert.deepEqual(plan.manifest.dependencies, { "@types/ms": "2.1.0", debug: "2.6.9", ms: "2.1.3", "old-ms": "npm:ms@2.0.0", "use-sync-external-store": "1.5.0" });
		assert.deepEqual((pkgs[""] as { dependencies: unknown }).dependencies, plan.manifest.dependencies);
	});
	it("nests deeper when a nested package conflicts again", () => {
		const p = (name: string, version: string, dependencies: Record<string, string> = {}) => ({ name, version, integrity: "sha512-x", dependencies, optionalDependencies: {}, optional: false });
		const placed = hoist({
			dependencies: { a: "a@1", b: "b@1" },
			optionalDependencies: {},
			packages: { "a@1": p("a", "1", { b: "b@2" }), "b@1": p("b", "1"), "b@2": p("b", "2", { a: "a@2" }), "a@2": p("a", "2") },
		});
		assert.deepEqual(Object.fromEntries([...placed].map(([k, v]) => [k, v.id])), {
			"node_modules/a": "a@1",
			"node_modules/b": "b@1",
			"node_modules/a/node_modules/b": "b@2",
			"node_modules/a/node_modules/b/node_modules/a": "a@2",
		});
	});
});

describe("pnpmInstallPlan", () => {
	it("is undefined without a pnpm-lock.yaml", () => {
		const d = temp();
		cpSync(FIXTURE, d, { recursive: true });
		rmSync(join(d, "pnpm-lock.yaml"));
		assert.equal(pnpmInstallPlan(d, join(d, "packages", "demo")), undefined);
	});
	it("refuses the install rather than float when the lockfile is stale", async () => {
		const d = temp();
		cpSync(FIXTURE, d, { recursive: true });
		writeFileSync(join(d, "packages", "demo", "package.json"), JSON.stringify({ ...DEMO, dependencies: { ...DEMO.dependencies, debug: "^2.6.9" } }));
		await assert.rejects(installSubdirDependencies(d, ["packages/demo"], resolveNpmCommand(["npm"]), []), /packages\/demo: cannot pin its dependencies .*out of date: debug/);
	});
	it("needs npm", async () => {
		await assert.rejects(installSubdirDependencies(FIXTURE, ["packages/demo"], resolveNpmCommand(["pnpm"]), []), /npmCommand runs pnpm/);
	});
});

const network = process.env.PI_LOCKFILE_NETWORK_TESTS === "1";
const hasPnpm = spawnSync("pnpm", ["--version"]).status === 0;

describe("against the npm registry", { skip: network ? false : "set PI_LOCKFILE_NETWORK_TESTS=1" }, () => {
	it("installs exactly the locked versions with npm ci", async () => {
		const d = temp();
		cpSync(FIXTURE, d, { recursive: true });
		const r = await installSubdirDependencies(d, ["packages/demo"], resolveNpmCommand(["npm"]), []);
		assert.equal(r.usedPackageLock, true);
		const version = (p: string) => JSON.parse(readFileSync(join(d, "packages", "demo", "node_modules", p, "package.json"), "utf-8")).version;
		assert.equal(version("ms"), "2.1.3");
		assert.equal(version("debug/node_modules/ms"), "2.0.0");
		assert.equal(version("old-ms"), "2.0.0");
		assert.ok(!existsSync(join(d, "packages", "demo", "node_modules", "react")), "peers are not installed");
		assert.ok(!existsSync(join(d, ".pi-lockfile-deps")));
	});

	it("round-trips through pnpm import to the same versions and checksums", { skip: hasPnpm ? false : "pnpm is not installed" }, () => {
		const original = pnpmSlice(readPnpmLock(LOCK), "packages/demo", manifestOf(DEMO));
		const plan = npmPlanFromSlice(original);
		const d = temp();
		writeFileSync(join(d, "package.json"), JSON.stringify(plan.manifest, null, 2));
		writeFileSync(join(d, "package-lock.json"), JSON.stringify(plan.packageLock, null, 2));
		execFileSync("pnpm", ["import", "--config.auto-install-peers=false"], { cwd: d, stdio: "pipe" });
		const imported = pnpmSlice(readPnpmLock(readFileSync(join(d, "pnpm-lock.yaml"), "utf-8")), ".", plan.manifest);
		assert.deepEqual(imported.dependencies, original.dependencies);
		assert.deepEqual(imported.optionalDependencies, original.optionalDependencies);
		assert.deepEqual(imported.packages, original.packages);
	});
});
