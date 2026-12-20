/**
 * Exact dependency versions for a package inside a pnpm monorepo, from the repository's
 * pnpm-lock.yaml, as a package-lock.json that `npm ci` installs.
 *
 * pnpm itself is not run: it reads settings and hooks from the repository (pnpm-workspace.yaml,
 * .pnpmfile.cjs, packageManager), and some of those run upstream code during the install.
 * Instead the package's slice of the lockfile is translated:
 *
 * 1. Take the package's importer (`packages/pi-foo`) and check that it matches the package's
 *    package.json, like `pnpm install --frozen-lockfile` would.
 * 2. Follow its `dependencies` and `optionalDependencies` through `snapshots` (resolved peers
 *    left out, as npm's --legacy-peer-deps does), collecting each package's integrity and
 *    os/cpu/libc from `packages`.
 * 3. Lay the result out as npm's hoisted node_modules tree and write lockfile v3, with
 *    registry tarball URLs rebuilt from name and version. `npm ci` then checks every tarball
 *    against the integrity from the audited commit's lockfile.
 *
 * Anything that cannot be reproduced that way is refused rather than installed unpinned:
 * an importer out of date with package.json, a sibling (`link:`), a local, git or tarball
 * dependency, and a patched dependency.
 *
 * Supports pnpm lockfile 9.x (pnpm 9 and later). pnpm 11+ writes two YAML documents, the
 * first for pnpm's own environment; the last one is the project's lockfile.
 */

import { existsSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

export const PNPM_LOCK = "pnpm-lock.yaml";
const REGISTRY = "https://registry.npmjs.org/";

// ---------- YAML, the subset pnpm writes ----------

type Yaml = string | boolean | null | Yaml[] | { [key: string]: Yaml };

interface Line {
	no: number;
	indent: number;
	text: string;
}

/**
 * Parse the YAML pnpm writes for its lockfile: block mappings and sequences, flow mappings and
 * sequences on one line, plain, quoted and `|`/`>` block scalars, several documents. Anything
 * else (anchors, tags, tabs, multi-line flow collections, ...) is an error, not a guess.
 * Plain scalars stay strings except true, false and null.
 */
export function parseYamlDocuments(text: string): Yaml[] {
	const raw = text.replace(/^\uFEFF/, "").split(/\r?\n/);
	const docs: Line[][] = [[]];
	raw.forEach((line, i) => {
		if (/^(---|\.\.\.)\s*$/.test(line)) {
			if (docs[docs.length - 1]!.length > 0) docs.push([]);
			return;
		}
		if (/^\s*(#.*)?$/.test(line)) return;
		const indent = line.match(/^ */)![0].length;
		if (line[indent] === "\t") throw new Error(`line ${i + 1}: tab indentation`);
		docs[docs.length - 1]!.push({ no: i + 1, indent, text: line.slice(indent) });
	});
	return docs.filter((d) => d.length > 0).map((lines) => new BlockParser(raw, lines).document());
}

class BlockParser {
	private i = 0;
	private readonly raw: string[];
	private readonly lines: Line[];
	constructor(raw: string[], lines: Line[]) {
		this.raw = raw;
		this.lines = lines;
	}

	document(): Yaml {
		const value = this.block(this.lines[0]!.indent);
		if (this.i < this.lines.length) throw this.error(this.lines[this.i]!, "unexpected indentation");
		return value;
	}

	private error(line: Line, message: string): Error {
		return new Error(`line ${line.no}: ${message}`);
	}

	private block(indent: number): Yaml {
		const first = this.lines[this.i]!;
		return first.text === "-" || first.text.startsWith("- ") ? this.sequence(indent) : this.mapping(indent);
	}

	private sequence(indent: number): Yaml[] {
		const out: Yaml[] = [];
		while (this.i < this.lines.length) {
			const line = this.lines[this.i]!;
			if (line.indent !== indent || !(line.text === "-" || line.text.startsWith("- "))) break;
			this.i++;
			const rest = line.text.slice(1).trimStart();
			if (rest === "") out.push(this.nested(indent, line));
			else if (/^[^'"[{].*?:( |$)/.test(rest) && !rest.startsWith("- ")) throw this.error(line, "mapping inside a sequence item is not supported");
			else out.push(this.inline(rest, line, indent));
		}
		return out;
	}

	private mapping(indent: number): { [key: string]: Yaml } {
		const out: { [key: string]: Yaml } = {};
		while (this.i < this.lines.length) {
			const line = this.lines[this.i]!;
			if (line.indent < indent) break;
			if (line.indent > indent) throw this.error(line, "unexpected indentation");
			if (line.text === "-" || line.text.startsWith("- ")) break;
			this.i++;
			const [key, rest] = splitKey(line.text, () => this.error(line, "expected key: value"));
			if (Object.hasOwn(out, key)) throw this.error(line, `duplicate key ${JSON.stringify(key)}`);
			out[key] = rest === "" ? this.nested(indent, line) : this.inline(rest, line, indent);
		}
		return out;
	}

	/** The value of `key:` with nothing after it: a deeper block, a sequence at the same indent, or null. */
	private nested(indent: number, at: Line): Yaml {
		const next = this.lines[this.i];
		if (next && next.indent > indent) return this.block(next.indent);
		if (next && next.indent === indent && (next.text === "-" || next.text.startsWith("- ")) && !at.text.startsWith("-")) return this.sequence(indent);
		return null;
	}

	private inline(rest: string, line: Line, indent: number): Yaml {
		const block = rest.match(/^([|>])([+-]?)$/);
		if (block) return this.blockScalar(block[1]!, block[2]!, line, indent);
		if (/^[&*!]/.test(rest)) throw this.error(line, "anchors, aliases and tags are not supported");
		try {
			return parseFlow(rest);
		} catch (e) {
			throw this.error(line, (e as Error).message);
		}
	}

	private blockScalar(style: string, chomp: string, at: Line, indent: number): string {
		// Read raw source lines: block scalars keep blank lines, which the line list dropped.
		const body: string[] = [];
		let contentIndent: number | undefined;
		let srcNo = at.no; // 1-based number of the header line; raw[srcNo] is the next line
		while (srcNo < this.raw.length) {
			const src = this.raw[srcNo]!;
			const ind = src.match(/^ */)![0].length;
			if (src.trim() !== "") {
				if (ind <= indent) break;
				contentIndent ??= ind;
				if (ind < contentIndent) throw new Error(`line ${srcNo + 1}: block scalar indentation`);
			}
			body.push(src.trim() === "" ? "" : src.slice(contentIndent));
			srcNo++;
		}
		while (body.length > 0 && body[body.length - 1] === "" && chomp !== "+") body.pop();
		while (this.i < this.lines.length && this.lines[this.i]!.no <= srcNo) this.i++;
		let text = style === "|" ? body.join("\n") : body.reduce((acc, l, k) => (k === 0 ? l : acc + (l === "" || body[k - 1] === "" ? "\n" : " ") + l), "");
		if (chomp !== "-") text += "\n";
		return text;
	}
}

/** Split `key: rest` (rest may be empty), with a plain, single- or double-quoted key. */
function splitKey(text: string, fail: () => Error): [string, string] {
	let key: string;
	let after: string;
	if (text.startsWith("'") || text.startsWith('"')) {
		const [value, end] = readQuoted(text, 0);
		key = value;
		after = text.slice(end);
	} else {
		const m = text.match(/^(.*?):(?= |$)/);
		if (!m) throw fail();
		key = m[1]!;
		after = text.slice(m[1]!.length);
		if (key === "" || /^[[{&*!|>%@`]/.test(key)) throw fail();
	}
	const m = after.match(/^:(?: +(.*))?$/);
	if (!m) throw fail();
	return [key, (m[1] ?? "").trimEnd()];
}

/** Read a quoted scalar starting at `start`; returns the value and the index after the closing quote. */
function readQuoted(text: string, start: number): [string, number] {
	const q = text[start]!;
	let out = "";
	let i = start + 1;
	while (i < text.length) {
		const c = text[i]!;
		if (q === "'" && c === "'") {
			if (text[i + 1] === "'") {
				out += "'";
				i += 2;
				continue;
			}
			return [out, i + 1];
		}
		if (q === '"' && c === "\\") {
			const esc = text[i + 1];
			const simple: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", n: "\n", t: "\t", r: "\r", "0": "\0", " ": " " };
			if (esc !== undefined && simple[esc] !== undefined) {
				out += simple[esc];
				i += 2;
				continue;
			}
			const hex = esc === "x" ? 2 : esc === "u" ? 4 : esc === "U" ? 8 : 0;
			const digits = text.slice(i + 2, i + 2 + hex);
			if (hex === 0 || !/^[0-9a-fA-F]+$/.test(digits) || digits.length !== hex) throw new Error(`unsupported escape \\${esc ?? ""}`);
			out += String.fromCodePoint(Number.parseInt(digits, 16));
			i += 2 + hex;
			continue;
		}
		if (q === '"' && c === '"') return [out, i + 1];
		out += c;
		i++;
	}
	throw new Error("unterminated quoted string");
}

function plainScalar(s: string): Yaml {
	if (s === "true") return true;
	if (s === "false") return false;
	if (s === "null" || s === "~") return null;
	return s;
}

/** A complete inline value: a flow collection, a quoted scalar or a plain scalar. */
function parseFlow(text: string): Yaml {
	let i = 0;
	const ws = () => {
		while (text[i] === " ") i++;
	};
	const value = (inFlow: boolean): Yaml => {
		ws();
		const c = text[i];
		if (c === "{") {
			i++;
			const out: { [key: string]: Yaml } = {};
			ws();
			if (text[i] === "}") {
				i++;
				return out;
			}
			for (;;) {
				ws();
				let key: string;
				if (text[i] === "'" || text[i] === '"') {
					[key, i] = readQuoted(text, i);
				} else {
					const m = text.slice(i).match(/^(.*?):(?=[ ,}]|$)/);
					if (!m) throw new Error("expected key in flow mapping");
					key = m[1]!.trim();
					i += m[1]!.length;
				}
				ws();
				if (text[i] !== ":") throw new Error("expected : in flow mapping");
				i++;
				if (Object.hasOwn(out, key)) throw new Error(`duplicate key ${JSON.stringify(key)}`);
				out[key] = value(true);
				ws();
				if (text[i] === ",") {
					i++;
					continue;
				}
				if (text[i] === "}") {
					i++;
					return out;
				}
				throw new Error("expected , or } in flow mapping");
			}
		}
		if (c === "[") {
			i++;
			const out: Yaml[] = [];
			ws();
			if (text[i] === "]") {
				i++;
				return out;
			}
			for (;;) {
				out.push(value(true));
				ws();
				if (text[i] === ",") {
					i++;
					continue;
				}
				if (text[i] === "]") {
					i++;
					return out;
				}
				throw new Error("expected , or ] in flow sequence");
			}
		}
		if (c === "'" || c === '"') {
			const [s, end] = readQuoted(text, i);
			i = end;
			return s;
		}
		const start = i;
		if (inFlow) while (i < text.length && !",]}".includes(text[i]!)) i++;
		else i = text.length;
		const s = text.slice(start, i).trim();
		if (s === "" && !inFlow) throw new Error("empty value");
		return plainScalar(s);
	};
	const out = value(false);
	ws();
	if (i !== text.length) throw new Error(`unexpected ${JSON.stringify(text.slice(i))}`);
	return out;
}

// ---------- pnpm lockfile 9 ----------

interface PnpmLock {
	lockfileVersion: string;
	importers: Record<string, Importer>;
	packages: Record<string, PackageInfo>;
	snapshots: Record<string, Snapshot>;
	patchedDependencies?: Record<string, unknown>;
}

interface Importer {
	dependencies?: Record<string, { specifier: string; version: string }>;
	optionalDependencies?: Record<string, { specifier: string; version: string }>;
}

interface PackageInfo {
	resolution: { integrity?: string; tarball?: string; type?: string };
	peerDependencies?: Record<string, string>;
	patched?: boolean;
	os?: string[];
	cpu?: string[];
	libc?: string[];
}

interface Snapshot {
	dependencies?: Record<string, string>;
	optionalDependencies?: Record<string, string>;
}

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The project's lockfile from pnpm-lock.yaml text (the last document, for pnpm 11+). */
export function readPnpmLock(text: string): PnpmLock {
	let docs: Yaml[];
	try {
		docs = parseYamlDocuments(text);
	} catch (e) {
		throw new Error(`${PNPM_LOCK}: ${(e as Error).message}`);
	}
	const doc = docs[docs.length - 1];
	if (!isMap(doc)) throw new Error(`${PNPM_LOCK}: not a lockfile`);
	const version = doc.lockfileVersion;
	if (typeof version !== "string" || !/^9(\.\d+)?$/.test(version)) {
		throw new Error(`${PNPM_LOCK}: lockfileVersion ${JSON.stringify(version)} is not supported (only 9.x, written by pnpm 9 and later)`);
	}
	for (const key of ["importers", "packages", "snapshots"]) {
		if (doc[key] !== undefined && doc[key] !== null && !isMap(doc[key])) throw new Error(`${PNPM_LOCK}: ${key} is not a mapping`);
	}
	return {
		lockfileVersion: version,
		importers: (doc.importers ?? {}) as unknown as Record<string, Importer>,
		packages: (doc.packages ?? {}) as unknown as Record<string, PackageInfo>,
		snapshots: (doc.snapshots ?? {}) as unknown as Record<string, Snapshot>,
		patchedDependencies: isMap(doc.patchedDependencies) ? doc.patchedDependencies : undefined,
	};
}

/** One package of the slice, by `name@version` (no peer suffix). */
export interface LockedPackage {
	name: string;
	version: string;
	integrity: string;
	/** Dependencies by the name they are installed under (an alias or the package name) → package id. */
	dependencies: Record<string, string>;
	optionalDependencies: Record<string, string>;
	/** Only reachable through optional dependencies. */
	optional: boolean;
	os?: string[];
	cpu?: string[];
	libc?: string[];
}

export interface PnpmSlice {
	/** Package id of each direct dependency, by the name it is installed under. */
	dependencies: Record<string, string>;
	optionalDependencies: Record<string, string>;
	/** By package id, `name@version`. */
	packages: Record<string, LockedPackage>;
}

interface Ref {
	/** Snapshot key: id plus any peer suffix. */
	snapshot: string;
	/** Package key: `name@version`. */
	id: string;
	name: string;
	version: string;
}

/** Where a lockfile dependency value points (`1.2.3`, `1.2.3(peer@1)`, an alias `pkg@1.2.3`, `link:..`). */
function refOf(depName: string, value: string, where: string): Ref {
	if (/^(link|file|workspace|portal):/.test(value)) throw new Error(`${where}: ${depName} is ${value}, a local or workspace package, which cannot be installed from the registry`);
	const paren = value.indexOf("(");
	const base = paren === -1 ? value : value.slice(0, paren);
	const at = base.lastIndexOf("@");
	if (at > 0) {
		const name = base.slice(0, at);
		const version = base.slice(at + 1);
		return { snapshot: value, id: base, name, version };
	}
	return { snapshot: `${depName}@${value}`, id: `${depName}@${base}`, name: depName, version: base };
}

/** The importer id of a package directory: its path from the lockfile's directory, with `/`. */
export function importerIdOf(root: string, dir: string): string {
	const rel = relative(root, dir).split(sep).join("/");
	return rel === "" ? "." : rel;
}

/**
 * The part of the lockfile that the package at importer `importerId` installs at runtime,
 * checked against the package's manifest (`dependencies` and `optionalDependencies`).
 */
export function pnpmSlice(lock: PnpmLock, importerId: string, manifest: { dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> }): PnpmSlice {
	const importer = lock.importers[importerId];
	if (!isMap(importer)) throw new Error(`${PNPM_LOCK} has no importer ${importerId}`);
	const where = `${PNPM_LOCK} importer ${importerId}`;
	const direct: Record<"dependencies" | "optionalDependencies", Record<string, Ref>> = { dependencies: {}, optionalDependencies: {} };
	for (const field of ["dependencies", "optionalDependencies"] as const) {
		const wanted = manifest[field] ?? {};
		const locked = (importer[field] ?? {}) as Record<string, { specifier: string; version: string }>;
		for (const name of Object.keys(wanted)) {
			if (!isMap(locked[name])) throw new Error(`${where} is out of date: ${field} ${name} is in package.json but not in the lockfile`);
		}
		for (const [name, entry] of Object.entries(locked)) {
			if (!isMap(entry) || typeof entry.specifier !== "string" || typeof entry.version !== "string") throw new Error(`${where}: malformed ${field} entry ${name}`);
			if (!(name in wanted)) throw new Error(`${where} is out of date: ${field} ${name} is in the lockfile but not in package.json`);
			if (wanted[name] !== entry.specifier) {
				throw new Error(`${where} is out of date: ${name} is ${JSON.stringify(wanted[name])} in package.json but ${JSON.stringify(entry.specifier)} in the lockfile`);
			}
			direct[field][name] = refOf(name, entry.version, where);
		}
	}

	const packages: Record<string, LockedPackage> = {};
	const edges = new Map<string, { required: string[]; all: string[] }>();
	const visit = (ref: Ref, via: string): void => {
		if (packages[ref.id]) return;
		const info = lock.packages[ref.id];
		const snap = lock.snapshots[ref.snapshot];
		if (!isMap(info)) throw new Error(`${PNPM_LOCK}: no packages entry for ${ref.id} (needed by ${via})`);
		if (snap !== undefined && snap !== null && !isMap(snap)) throw new Error(`${PNPM_LOCK}: malformed snapshot ${ref.snapshot}`);
		if (snap === undefined) throw new Error(`${PNPM_LOCK}: no snapshots entry for ${ref.snapshot} (needed by ${via})`);
		if (info.patched === true || ref.snapshot.includes("(patch_hash=") || (lock.patchedDependencies && Object.keys(lock.patchedDependencies).some((k) => k === ref.name || k === ref.id))) {
			throw new Error(`${ref.id} is patched by pnpm (patchedDependencies), which npm cannot reproduce`);
		}
		const res = info.resolution;
		if (!isMap(res)) throw new Error(`${PNPM_LOCK}: ${ref.id} has no resolution`);
		if (res.type !== undefined) throw new Error(`${ref.id} resolves to a ${String(res.type)} source, not the npm registry`);
		if (res.tarball !== undefined) throw new Error(`${ref.id} resolves to ${String(res.tarball)}, not the npm registry`);
		if (typeof res.integrity !== "string" || !/^sha(512|384|256|1)-[A-Za-z0-9+/=]+$/.test(res.integrity)) throw new Error(`${ref.id} has no integrity checksum`);
		const peers = new Set(Object.keys(isMap(info.peerDependencies) ? info.peerDependencies : {}));
		const deps: Record<string, string> = {};
		const optDeps: Record<string, string> = {};
		const next: Ref[] = [];
		const required: string[] = [];
		const all: string[] = [];
		for (const field of ["dependencies", "optionalDependencies"] as const) {
			const list = snap?.[field];
			if (list === undefined) continue;
			if (!isMap(list)) throw new Error(`${PNPM_LOCK}: malformed ${field} of ${ref.snapshot}`);
			for (const [name, value] of Object.entries(list)) {
				if (field === "dependencies" && peers.has(name)) continue; // a resolved peer
				if (typeof value !== "string") throw new Error(`${PNPM_LOCK}: malformed ${field} ${name} of ${ref.snapshot}`);
				const dep = refOf(name, value, `${PNPM_LOCK} snapshot ${ref.snapshot}`);
				(field === "dependencies" ? deps : optDeps)[name] = dep.id;
				all.push(dep.id);
				if (field === "dependencies") required.push(dep.id);
				next.push(dep);
			}
		}
		const strings = (v: unknown) => (Array.isArray(v) && v.every((x) => typeof x === "string") && v.length > 0 ? (v as string[]) : undefined);
		packages[ref.id] = {
			name: ref.name,
			version: ref.version,
			integrity: res.integrity,
			dependencies: deps,
			optionalDependencies: optDeps,
			optional: false,
			...(strings(info.os) ? { os: strings(info.os) } : {}),
			...(strings(info.cpu) ? { cpu: strings(info.cpu) } : {}),
			...(strings(info.libc) ? { libc: strings(info.libc) } : {}),
		};
		edges.set(ref.id, { required, all });
		for (const dep of next) visit(dep, ref.id);
	};
	for (const field of ["dependencies", "optionalDependencies"] as const) for (const ref of Object.values(direct[field])) visit(ref, importerId);

	// Optional = not reachable from the package through required edges alone (computed for this
	// slice, not taken from pnpm's flag, which describes the whole workspace).
	const requiredSet = new Set<string>();
	const queue = Object.values(direct.dependencies).map((r) => r.id);
	while (queue.length > 0) {
		const id = queue.shift()!;
		if (requiredSet.has(id)) continue;
		requiredSet.add(id);
		queue.push(...(edges.get(id)?.required ?? []));
	}
	for (const [id, pkg] of Object.entries(packages)) pkg.optional = !requiredSet.has(id);

	const ids = (refs: Record<string, Ref>) => Object.fromEntries(Object.entries(refs).map(([name, r]) => [name, r.id]));
	return { dependencies: ids(direct.dependencies), optionalDependencies: ids(direct.optionalDependencies), packages };
}

// ---------- npm package-lock.json ----------

/** How a dependency on package `id` is written under the name `as`: a version, or an npm: alias. */
function specOf(as: string, pkg: LockedPackage): string {
	return as === pkg.name ? pkg.version : `npm:${pkg.name}@${pkg.version}`;
}

function tarballOf(pkg: LockedPackage): string {
	const base = pkg.name.startsWith("@") ? pkg.name.split("/")[1]! : pkg.name;
	return `${REGISTRY}${pkg.name}/-/${base}-${pkg.version}.tgz`;
}

const pathOf = (loc: string[]) => loc.map((n) => `node_modules/${n}`).join("/");

/**
 * npm's hoisted layout: each dependency as high in node_modules as it can go without
 * changing what any package resolves, nested under its dependent on a version conflict.
 * Returns location (as node_modules path segments) → package id.
 */
export function hoist(slice: PnpmSlice): Map<string, { loc: string[]; id: string }> {
	const placed = new Map<string, { loc: string[]; id: string }>();
	const at = (loc: string[]) => placed.get(pathOf(loc));
	const edgesOf = (id: string | undefined) => {
		const deps = id === undefined ? { ...slice.dependencies, ...slice.optionalDependencies } : { ...slice.packages[id]!.dependencies, ...slice.packages[id]!.optionalDependencies };
		return Object.entries(deps).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	};
	/** What `name` resolves to from a package at `loc`, Node's way: walk up the node_modules. */
	const resolveFrom = (loc: string[], name: string) => {
		for (let i = loc.length; i >= 0; i--) {
			const hit = at([...loc.slice(0, i), name]);
			if (hit) return hit;
		}
		return undefined;
	};
	const queue: { loc: string[]; id: string | undefined }[] = [{ loc: [], id: undefined }];
	while (queue.length > 0) {
		const { loc, id } = queue.shift()!;
		for (const [name, depId] of edgesOf(id)) {
			const found = resolveFrom(loc, name);
			if (found?.id === depId) continue;
			// Nothing on the way up: the top. A different version on the way up: right under this package.
			const target = found ? [...loc, name] : [name];
			if (at(target)) throw new Error(`cannot place ${depId} at ${pathOf(target)}`);
			placed.set(pathOf(target), { loc: target, id: depId });
			queue.push({ loc: target, id: depId });
		}
	}
	// Placement only ever adds below a package before that package's dependents are walked, so
	// nothing resolved earlier changes; check anyway.
	for (const { loc, id } of [{ loc: [] as string[], id: undefined as string | undefined }, ...placed.values()]) {
		for (const [name, depId] of edgesOf(id)) {
			if (resolveFrom(loc, name)?.id !== depId) throw new Error(`layout error: ${name} from ${pathOf(loc) || "the root"} does not resolve to ${depId}`);
		}
	}
	return placed;
}

export interface NpmInstallPlan {
	/** package.json for the directory npm installs into. */
	manifest: { name: string; version: string; private: true; dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> };
	/** package-lock.json (v3) for the same directory. */
	packageLock: Record<string, unknown>;
}

export function npmPlanFromSlice(slice: PnpmSlice): NpmInstallPlan {
	const specs = (deps: Record<string, string>) => {
		const out = Object.fromEntries(Object.entries(deps).map(([as, id]) => [as, specOf(as, slice.packages[id]!)]));
		return Object.keys(out).length > 0 ? out : undefined;
	};
	const rootDeps = specs(slice.dependencies);
	const rootOpt = specs(slice.optionalDependencies);
	const manifest = { name: "pi-lockfile-deps", version: "0.0.0", private: true as const, ...(rootDeps ? { dependencies: rootDeps } : {}), ...(rootOpt ? { optionalDependencies: rootOpt } : {}) };
	const packages: Record<string, unknown> = { "": { name: manifest.name, version: manifest.version, ...(rootDeps ? { dependencies: rootDeps } : {}), ...(rootOpt ? { optionalDependencies: rootOpt } : {}) } };
	const placed = [...hoist(slice).entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	for (const [path, { loc, id }] of placed) {
		const pkg = slice.packages[id]!;
		const deps = specs(pkg.dependencies);
		const opt = specs(pkg.optionalDependencies);
		packages[path] = {
			...(loc[loc.length - 1] !== pkg.name ? { name: pkg.name } : {}),
			version: pkg.version,
			resolved: tarballOf(pkg),
			integrity: pkg.integrity,
			...(pkg.optional ? { optional: true } : {}),
			...(deps ? { dependencies: deps } : {}),
			...(opt ? { optionalDependencies: opt } : {}),
			...(pkg.os ? { os: pkg.os } : {}),
			...(pkg.cpu ? { cpu: pkg.cpu } : {}),
			...(pkg.libc ? { libc: pkg.libc } : {}),
		};
	}
	return { manifest, packageLock: { name: manifest.name, version: manifest.version, lockfileVersion: 3, requires: true, packages } };
}

/**
 * The npm install plan for the package at `dir` inside the checkout at `root`, from the root's
 * pnpm-lock.yaml; undefined if there is none. Throws if the lockfile cannot be reproduced.
 */
export function pnpmInstallPlan(root: string, dir: string): NpmInstallPlan | undefined {
	const lockPath = join(root, PNPM_LOCK);
	if (!existsSync(lockPath)) return undefined;
	const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf-8"));
	const pick = (v: unknown) => (isMap(v) ? (v as Record<string, string>) : undefined);
	const slice = pnpmSlice(readPnpmLock(readFileSync(lockPath, "utf-8")), importerIdOf(root, dir), {
		dependencies: pick(manifest?.dependencies),
		optionalDependencies: pick(manifest?.optionalDependencies),
	});
	return npmPlanFromSlice(slice);
}
