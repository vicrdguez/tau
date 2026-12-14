import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import {
	type AdminRequest,
	fromDirectory,
	requestAdmin,
	startServer,
} from "../host/index.js";
import { printReload } from "./reload.js";

const USAGE = `usage: tau [--port PORT] [--allow-host NAME]...  start the server on ~/.tau and 127.0.0.1:6283
       tau device pair NAME             print a pairing code for a new device
       tau device revoke NAME           refuse that device from now on
       tau device list                  list the paired devices
       tau extension reload             reload installed extensions
`;

function parse(argv: readonly string[]): AdminRequest | undefined {
	const [group, command, device, ...rest] = argv;
	if (group === "extension" && command === "reload" && argv.length === 2)
		return { command: "extension_reload" };
	if (group !== "device" || rest.length > 0) return undefined;
	if (command === "list" && device === undefined) return { command };
	if ((command === "pair" || command === "revoke") && device !== undefined)
		return { command, device };
	return undefined;
}

const when = (ms: number) => new Date(ms).toISOString();

export function serverConfig(
	argv: readonly string[],
): { port: number; allowedHosts: string[] } | undefined {
	const allowedHosts: string[] = [];
	let port = 6283;
	for (let i = 0; i < argv.length; i += 2) {
		const value = argv[i + 1];
		if (value === undefined) return undefined;
		if (argv[i] === "--allow-host") allowedHosts.push(value);
		else if (
			argv[i] === "--port" &&
			/^\d+$/.test(value) &&
			Number(value) <= 65535
		)
			port = Number(value);
		else return undefined;
	}
	return { port, allowedHosts };
}

type FileConfig = {
	allowedHosts: string[];
	excludeModels: string[];
	contextWindows: Record<string, number>;
};

async function readConfig(home: string): Promise<FileConfig> {
	const filename = path.join(home, "config.json");
	const contents = await readFile(filename, "utf8").catch(
		(error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return undefined;
			throw error;
		},
	);
	if (contents === undefined)
		return { allowedHosts: [], excludeModels: [], contextWindows: {} };

	let config: unknown;
	try {
		config = JSON.parse(contents);
	} catch (error) {
		throw new Error(`Invalid JSON in ${filename}`, { cause: error });
	}
	if (config === null || typeof config !== "object" || Array.isArray(config))
		throw new Error(`Invalid ${filename}: expected a JSON object`);

	const fields = config as Record<string, unknown>;
	function readList(key: "allowedHosts" | "excludeModels"): string[] {
		const value = fields[key];
		if (value === undefined) return [];
		if (
			!Array.isArray(value) ||
			!value.every((item: unknown) => typeof item === "string")
		)
			throw new Error(
				`Invalid ${filename}: expected ${key} to be an array of strings`,
			);
		return value;
	}

	const contextWindows = fields.contextWindows ?? {};
	if (
		contextWindows === null ||
		typeof contextWindows !== "object" ||
		Array.isArray(contextWindows) ||
		!Object.values(contextWindows).every(
			(value: unknown) => Number.isSafeInteger(value) && Number(value) > 0,
		)
	)
		throw new Error(
			`Invalid ${filename}: expected contextWindows to map provider/model to a positive integer`,
		);

	return {
		allowedHosts: readList("allowedHosts"),
		excludeModels: readList("excludeModels"),
		contextWindows: contextWindows as Record<string, number>,
	};
}

async function serve(
	home: string,
	{ contextWindows, ...config }: FileConfig & { port: number },
): Promise<number> {
	const { loadModels } = await import("./catalog.js");
	const { NodeExecutionEnv } = await import(
		"@earendil-works/pi-durable/env/node"
	);
	const { piLogins } = await import("./credentials.js");
	const agentDir =
		process.env.PI_CODING_AGENT_DIR ?? path.join(homedir(), ".pi", "agent");
	const models = await loadModels(
		home,
		piLogins(path.join(agentDir, "auth.json")),
		contextWindows,
	);
	const server = await startServer({
		home,
		source: fromDirectory(path.join(home, "extensions")),
		models,
		env: (target) => new NodeExecutionEnv({ cwd: target.cwd ?? process.cwd() }),
		...config,
	});
	for (const { project, reason } of server.skipped)
		process.stderr.write(`tau: skipped ${project}: ${reason}\n`);
	process.stdout.write(
		`tau: listening on http://127.0.0.1:${server.address.port}\n`,
	);
	await new Promise<void>((resolve) => {
		const stop = () => {
			process.once("SIGINT", () => process.exit(1));
			process.once("SIGTERM", () => process.exit(1));
			resolve();
		};
		process.once("SIGINT", stop);
		process.once("SIGTERM", stop);
	});
	await server.close();
	return 0;
}

/** `tau` with no argument serves; `tau device …` reaches the running server through its admin socket. */
export async function run(argv: readonly string[]): Promise<number> {
	const home = path.join(homedir(), ".tau");
	const config = argv[0] === "device" ? undefined : serverConfig(argv);
	if (config !== undefined) {
		const { allowedHosts, excludeModels, contextWindows } =
			await readConfig(home);
		return serve(home, {
			...config,
			allowedHosts: [...allowedHosts, ...config.allowedHosts],
			excludeModels,
			contextWindows,
		});
	}
	const request = parse(argv);
	if (request === undefined) {
		process.stderr.write(USAGE);
		return 2;
	}
	const result = await requestAdmin(home, request).catch(
		(error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT" || error.code === "ECONNREFUSED")
				return undefined;
			throw error;
		},
	);
	if (result === undefined) {
		process.stderr.write(`tau: no Tau server runs on ${home}\n`);
		return 1;
	}
	if ("error" in result) {
		process.stderr.write(`tau: ${result.error}\n`);
		return 1;
	}
	if ("reload" in result) return printReload(result.reload);
	if ("code" in result)
		process.stdout.write(
			`Pairing code: ${result.code}\nIt works once, until ${when(result.expiresAt)}.\n`,
		);
	else if ("devices" in result)
		for (const d of result.devices)
			process.stdout.write(
				`${d.device}\tpaired ${when(d.pairedAt)}${d.revokedAt === undefined ? "" : `\trevoked ${when(d.revokedAt)}`}\n`,
			);
	else process.stdout.write("Revoked.\n");
	return 0;
}
