/**
 * Client configuration and list loading.
 *
 * Config lives next to pi's own settings, at `<agentDir>/pi-lockfile.json`:
 *
 *   {
 *     "lists": ["https://example.org/pi/default.json", "./lists/laptop.json"],
 *     "guardNativeInstalls": true
 *   }
 *
 * Lists are fetched on every sync. A list that cannot be fetched falls back to the last
 * copy that validated (fail-static); a list with no such copy stops the whole sync.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isObject, type ParsedList, parseList } from "./list.ts";
import { writeFileAtomic } from "./settings.ts";

export const CONFIG_FILE = "pi-lockfile.json";
export const STATE_DIR = "pi-lockfile";

export interface ClientConfig {
	path: string;
	lists: string[];
	/** Add --ignore-scripts to pi's npmCommand so pi's own installs skip lifecycle scripts too. */
	guardNativeInstalls: boolean;
}

export function getAgentDir(): string {
	const env = process.env.PI_CODING_AGENT_DIR;
	if (env) return resolve(expandHome(env));
	return join(homedir(), ".pi", "agent");
}

export function configPathOf(agentDir: string): string {
	return join(agentDir, CONFIG_FILE);
}

export function stateDirOf(agentDir: string): string {
	return join(agentDir, STATE_DIR);
}

/** Returns undefined when there is no config file: pi-lockfile then enforces nothing. */
export function loadConfig(agentDir: string): ClientConfig | undefined {
	const path = configPathOf(agentDir);
	if (!existsSync(path)) return undefined;
	let doc: unknown;
	try {
		doc = JSON.parse(stripBom(readFileSync(path, "utf-8")));
	} catch (err) {
		throw new Error(`${path}: ${(err as Error).message}`);
	}
	if (!isObject(doc)) throw new Error(`${path}: must be a JSON object`);
	for (const key of Object.keys(doc)) {
		if (!["lists", "guardNativeInstalls", "$schema"].includes(key)) {
			throw new Error(`${path}: unknown key "${key}"`);
		}
	}
	if (!Array.isArray(doc.lists) || doc.lists.length === 0 || !doc.lists.every((l: unknown) => typeof l === "string" && l.length > 0)) {
		throw new Error(`${path}: "lists" must be a non-empty array of URLs or paths`);
	}
	if (doc.guardNativeInstalls !== undefined && typeof doc.guardNativeInstalls !== "boolean") {
		throw new Error(`${path}: "guardNativeInstalls" must be a boolean`);
	}
	const base = dirname(path);
	const lists = (doc.lists as string[]).map((l) => normalizeLocation(l, base));
	return { path, lists, guardNativeInstalls: doc.guardNativeInstalls ?? true };
}

function normalizeLocation(location: string, base: string): string {
	if (/^https:\/\//i.test(location)) return location;
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(location)) {
		throw new Error(`list location must be https:// or a file path: ${location}`);
	}
	const expanded = expandHome(location);
	return isAbsolute(expanded) ? expanded : resolve(base, expanded);
}

export interface LoadedList {
	list: ParsedList;
	/** "fetched" when this sync read it, "cached" when it fell back to the last good copy. */
	from: "fetched" | "cached";
	fetchError?: string;
}

export interface LoadListsOptions {
	fetchTimeoutMs?: number;
	fetchImpl?: typeof fetch;
}

export async function loadLists(agentDir: string, config: ClientConfig, opts: LoadListsOptions = {}): Promise<LoadedList[]> {
	const cacheDir = join(stateDirOf(agentDir), "cache");
	const results: LoadedList[] = [];
	for (const location of config.lists) {
		const cachePath = join(cacheDir, `${createHash("sha256").update(location).digest("hex").slice(0, 16)}.json`);
		let text: string | undefined;
		let fetchError: string | undefined;
		try {
			text = await readLocation(location, opts);
		} catch (err) {
			fetchError = (err as Error).message;
		}
		if (text !== undefined) {
			// A list that fetches but does not validate is an error, not a reason to fall back:
			// falling back would hide a broken or tampered list behind an old good one.
			let doc: unknown;
			try {
				doc = JSON.parse(stripBom(text));
			} catch (err) {
				throw new Error(`${location}: not valid JSON: ${(err as Error).message}`);
			}
			const list = parseList(doc, location);
			mkdirSync(cacheDir, { recursive: true });
			writeFileAtomic(cachePath, JSON.stringify({ location, fetchedAt: new Date().toISOString(), doc }, null, 2));
			results.push({ list, from: "fetched" });
			continue;
		}
		if (!existsSync(cachePath)) {
			throw new Error(`${location}: could not be read (${fetchError}) and there is no cached copy`);
		}
		const cached = JSON.parse(readFileSync(cachePath, "utf-8"));
		results.push({ list: parseList(cached.doc, location), from: "cached", fetchError });
	}
	return results;
}

async function readLocation(location: string, opts: LoadListsOptions): Promise<string> {
	if (/^https:\/\//i.test(location)) {
		const doFetch = opts.fetchImpl ?? fetch;
		const res = await doFetch(location, {
			signal: AbortSignal.timeout(opts.fetchTimeoutMs ?? 15_000),
			headers: { accept: "application/json, text/plain" },
			redirect: "follow",
		});
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		if (res.url && !/^https:\/\//i.test(res.url)) throw new Error(`redirected off https to ${res.url}`);
		return await res.text();
	}
	return readFileSync(location, "utf-8");
}

export function expandHome(p: string): string {
	if (p === "~") return homedir();
	if (p.startsWith("~/")) return join(homedir(), p.slice(2));
	return p;
}

export function stripBom(s: string): string {
	return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}
