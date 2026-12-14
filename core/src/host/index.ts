import { chmod, mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import type { Server as NetServer } from "node:net";
import type {
	Api,
	ApiKeyAuth,
	Models,
	MutableModels,
	Provider as PiProvider,
} from "@earendil-works/pi-ai";
import type {
	AgentChange,
	Extension,
	HarnessOptions,
	JsonObject,
	Storage,
	Tx,
} from "@earendil-works/pi-durable";
import type { JsonSchema } from "@earendil-works/pi-schema";
import type { TelemetrySchemaDefinition } from "@earendil-works/pi-telemetry";
import { adminSocket, listenAdmin, refuseRunning } from "./admin.js";
import { reconcileProviders } from "./catalogue.js";
import { Devices } from "./devices.js";
import { type ExtensionSource, loadExtensions } from "./extensions.js";
import { handler } from "./http.js";
import { Projects } from "./projects.js";
import type { Outcome } from "./refusals.js";
import { type ReloadReport, reload } from "./reload.js";
import { openServerChat, type ServerChat } from "./server-chat.js";
import { StructuralQueue } from "./structural.js";
import { inspectTasks, taskLine } from "./task-reports.js";
import type { StartFromReference, WorkflowView } from "./workflow-contract.js";

export type { AdminRequest, AdminResult } from "./admin.js";
export { requestAdmin } from "./admin.js";
export type { DeviceInfo } from "./devices.js";
export type {
	ExtensionFailure,
	ExtensionScan,
	ExtensionSource,
} from "./extensions.js";
export { fromDirectory } from "./loader.js";
export type { ReloadReport } from "./reload.js";
export { taskLine } from "./task-reports.js";
export {
	qualifyWorkflowReference,
	type StartFromReference,
	type WorkflowInputData,
	type WorkflowReader,
	type WorkflowReference,
	type WorkflowView,
} from "./workflow-contract.js";

export type Provider<TApi extends Api = Api> = Pick<
	PiProvider<TApi>,
	"id" | "name" | "getModels" | "stream" | "streamSimple"
> & {
	readonly auth: { readonly apiKey: Pick<ApiKeyAuth, "name" | "resolve"> };
};

/** Read-only view of the server's chat catalog, current at each call. */
export type ModelCatalog = Pick<Models, "getModels">;

export type OptionCheck = (
	value: Readonly<Record<string, unknown>>,
) => readonly { path: string; message: string }[];

// docs/host.md, "Options".
export type ExtensionModule = {
	readonly extension: Extension;
	readonly telemetry?: TelemetrySchemaDefinition;
	readonly entry?: AgentChange | ((tx: Tx) => Promise<AgentChange>);
	readonly workflowView?: WorkflowView;
	readonly startFromReference?: StartFromReference;
	readonly providers?: (catalog: ModelCatalog) => readonly Provider[];
	readonly options?: {
		readonly schema: JsonSchema;
		readonly check?: OptionCheck;
		get(tx: Tx): Promise<JsonObject>;
		set(tx: Tx, value: JsonObject): Promise<void>;
	};
};

export type ServerOptions = {
	/** `~/.tau` in production: `devices.json`, `admin.sock`, `server/`, and `projects/`. */
	readonly home: string;
	/** Finds extension modules and any failures before projects open. */
	readonly source: ExtensionSource;
	readonly models: MutableModels;
	readonly env?: HarnessOptions["env"];
	readonly now?: () => number;
	/** Opens the server chat and project stores. Defaults to Node SQLite at the given file. */
	readonly storage?: (file: string) => Promise<Storage>;
	/** Default 6283. 0 asks the system for a free port. */
	readonly port?: number;
	/** Host names a proxy forwards with, beside the loopback names. */
	readonly allowedHosts?: readonly string[];
	/** Patterns that hide models from the models list without blocking selection. */
	readonly excludeModels?: readonly string[];
};

export type Server = {
	readonly address: { readonly host: "127.0.0.1"; readonly port: number };
	/** Directories under `projects/` that start did not open, and why. A resent `bind` finishes one. */
	readonly skipped: readonly {
		readonly project: string;
		readonly reason: string;
	}[];
	reload(): Promise<Outcome<ReloadReport>>;
	/** Ends every stream with `stopping`, then closes each store and releases its lock. */
	close(): Promise<void>;
};

function compileModelExclusions(
	patterns: readonly string[],
): (ref: string) => boolean {
	if (patterns.length === 0) return () => false;
	const alternatives = patterns
		.map((pattern) =>
			pattern.replace(/[\\^$.*+?()[\]{}|]/g, (char) =>
				char === "*" ? ".*" : `\\${char}`,
			),
		)
		.join("|");
	const matcher = new RegExp(`^(?:${alternatives})$`, "s");
	return (ref) => matcher.test(ref);
}

export async function startServer(options: ServerOptions): Promise<Server> {
	const { models } = options;
	const excludesModel = compileModelExclusions(options.excludeModels ?? []);
	const { catalogue } = await loadExtensions(options.source, models);
	const providers = catalogue.providers();
	await mkdir(options.home, { recursive: true, mode: 0o700 });
	await chmod(options.home, 0o700);
	const socket = adminSocket(options.home);
	const structural = new StructuralQueue();
	const projects = new Projects(options, catalogue, {
		structural,
		excludesModel,
	});
	const devices = await Devices.load(options.home, options.now ?? Date.now);
	let admin: NetServer | undefined;
	let chat: ServerChat | undefined;
	const closeStores = async () => {
		try {
			await projects.close();
		} finally {
			await chat?.close();
		}
	};
	try {
		reconcileProviders(models, [], providers);
		chat = await openServerChat(options, {
			projects,
			structural,
			models: () => models,
			excludesModel,
		});
		await projects.start();
		for (const task of await inspectTasks(projects))
			process.stderr.write(`tau: ${taskLine(task)}\n`);
		await refuseRunning(socket);
		admin = await listenAdmin(socket, devices, () => server.reload());
		const host = {
			chat,
			projects,
			devices,
			models: () => models,
			excludesModel,
			structural,
		};
		// All identities and the host are now available, including to recovered runs.
		projects.resume();
		chat.store.harness.resume();
		const http = createServer(handler(host, options.allowedHosts ?? []));
		await new Promise<void>((resolve, reject) => {
			http.once("error", reject);
			http.listen(options.port ?? 6283, "127.0.0.1", () => resolve());
		});
		const address = http.address();
		const port =
			typeof address === "object" && address !== null ? address.port : 0;
		const adminServer = admin;
		let closing: Promise<void> | undefined;
		let failure: Error | undefined;
		const server: Server = {
			address: { host: "127.0.0.1", port },
			skipped: projects.skipped,
			reload: () =>
				structural.run(async () => {
					const report = await reload(projects, options);
					if (report.status === "restart_required") {
						failure = new Error(
							report.failures[0]?.message ??
								"Restart required after publication failed.",
						);
						void server
							.close()
							.catch((error) =>
								process.stderr.write(`tau: ${String(error)}\n`),
							);
					}
					return { result: report };
				}),
			close: () => {
				closing ??= (async () => {
					await structural.close();
					devices.endAll("stopping");
					await new Promise((resolve) => {
						http.close(resolve);
						http.closeAllConnections();
					});
					await new Promise((resolve) => adminServer.close(resolve));
					await closeStores().finally(() => {
						reconcileProviders(models, projects.catalogue.providers(), []);
					});
					if (failure !== undefined) throw failure;
				})();
				return closing;
			},
		};
		return server;
	} catch (error) {
		await new Promise((resolve) =>
			admin ? admin.close(resolve) : resolve(undefined),
		);
		await closeStores().finally(() => {
			reconcileProviders(models, providers, []);
		});
		throw error;
	}
}
