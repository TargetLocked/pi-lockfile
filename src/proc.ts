import { execFile } from "node:child_process";

export interface RunOptions {
	cwd?: string;
	env?: Record<string, string | undefined>;
	timeoutMs?: number;
}

export interface RunResult {
	stdout: string;
	stderr: string;
}

/** Run a command without a shell. Rejects with the command line and its stderr on failure. */
export function run(command: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
	return new Promise((resolve, reject) => {
		execFile(
			command,
			args,
			{
				cwd: opts.cwd,
				env: { ...process.env, ...opts.env },
				timeout: opts.timeoutMs ?? 300_000,
				maxBuffer: 64 * 1024 * 1024,
				windowsHide: true,
			},
			(error, stdout, stderr) => {
				if (error) {
					const detail = String(stderr || error.message).trim().split("\n").slice(-5).join("\n");
					reject(new Error(`${command} ${args.join(" ")} failed: ${detail}`));
					return;
				}
				resolve({ stdout: String(stdout), stderr: String(stderr) });
			},
		);
	});
}
