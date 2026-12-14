import { spawn } from "node:child_process";
import { addAbortListener } from "node:events";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import type { Readable } from "node:stream";

async function executable(name: string, cwd: string, fallback: string[]) {
	const path = process.env.PATH?.split(delimiter) ?? [];
	for (const bin of [...path, ...fallback]) {
		const file = resolve(cwd, bin, name);
		try {
			if (!(await stat(file)).isFile()) continue;
			await access(file, constants.X_OK);
			return file;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "EACCES")
				throw error;
		}
	}
}

const quote = (word: string) => `'${word.replaceAll("'", "'\\''")}'`;

export async function activate(
	cwd: string,
	shell: string | undefined,
	signal: AbortSignal,
) {
	const target = shell === undefined ? "." : `.#${shell}`;
	const develop = ["develop", "--no-write-lock-file", target];
	const failed = (reason: string, reproduce?: string) =>
		new Error(
			`Devshell activation failed: nix ${develop.join(" ")}: ${reason}. ${
				reproduce === undefined
					? 'Use devshell: "host" to diagnose.'
					: `To see Nix's diagnostics, run bash(${JSON.stringify({ command: reproduce, devshell: "host" })}).`
			}`,
		);
	const nix = await executable("nix", cwd, [
		join(homedir(), ".nix-profile/bin"),
		join(
			process.env.XDG_STATE_HOME || join(homedir(), ".local/state"),
			"nix/profiles/profile/bin",
		),
		...(process.env.USER
			? [
					join(
						"/nix/var/nix/profiles/per-user",
						process.env.USER,
						"profile/bin",
					),
				]
			: []),
		"/nix/var/nix/profiles/default/bin",
		"/run/current-system/sw/bin",
	]);
	if (!nix) throw failed("Nix was not found on PATH or in the Nix profiles");
	// Resolve these before the hook runs: it may clear or replace PATH.
	const sh = await executable("sh", cwd, ["/bin", "/usr/bin"]);
	const env = await executable("env", cwd, ["/usr/bin", "/bin"]);
	if (!sh || !env) throw failed("sh or env was not found");
	signal.throwIfAborted();
	const nixBin = dirname(nix);
	const reproduce = `cd -- ${quote(cwd)} && PATH="\${PATH:+$PATH:}"${quote(nixBin)} ${quote(nix)} ${develop.join(" ")} -c ${quote(sh)} -c :`;
	const pathWithNix = (path?: string) =>
		path?.split(delimiter).includes(nixBin)
			? path
			: [path, nixBin].filter(Boolean).join(delimiter);
	const child = spawn(
		nix,
		[...develop, "-c", sh, "-c", 'exec "$1" -0 >&3 3>&-', "capture", env],
		{
			cwd,
			env: { ...process.env, PATH: pathWithNix(process.env.PATH) },
			detached: true,
			// Hook chatter and Nix diagnostics never enter the captured environment or tool output.
			stdio: ["ignore", "ignore", "ignore", "pipe"],
		},
	);
	const capture = child.stdio[3] as Readable;
	const chunks: Buffer[] = [];
	let unreadable = false;
	capture.on("data", (chunk: Buffer) => chunks.push(chunk));
	capture.on("error", () => {
		unreadable = true;
	});
	const stop = addAbortListener(signal, () => {
		if (child.pid === undefined) return;
		try {
			process.kill(-child.pid, "SIGKILL");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ESRCH")
				child.kill("SIGKILL");
		}
	});
	try {
		const [code, killed] = await new Promise<
			[number | null, NodeJS.Signals | null]
		>((done, reject) => {
			child.once("error", (error: NodeJS.ErrnoException) =>
				reject(
					failed(
						`could not start Nix (${error.code ?? "unknown error"})`,
						reproduce,
					),
				),
			);
			child.once("close", (code, killed) => done([code, killed]));
		});
		signal.throwIfAborted();
		if (code !== 0)
			throw failed(
				killed ? `Nix stopped on ${killed}` : `Nix exited with code ${code}`,
				reproduce,
			);
		const records = Buffer.concat(chunks).toString("utf8").split("\0");
		if (
			unreadable ||
			records.pop() !== "" ||
			!records.length ||
			records.some((record) => record.indexOf("=") < 1)
		)
			throw failed("Nix did not provide an exported environment", reproduce);
		const exported = Object.fromEntries(
			records.map((record) => {
				const equals = record.indexOf("=");
				return [record.slice(0, equals), record.slice(equals + 1)];
			}),
		);
		exported.PATH = pathWithNix(exported.PATH);
		return exported;
	} finally {
		stop[Symbol.dispose]();
	}
}
