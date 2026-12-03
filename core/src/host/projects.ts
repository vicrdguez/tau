import { mkdir, readdir } from "node:fs/promises";
import path from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
	type ConversationId,
	createRegistry,
	defineDoc,
	type Extension,
	type JsonObject,
	type Registry,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { arr, compile, obj, str } from "@earendil-works/pi-schema";
import { openStore, type Store } from "../store/host.js";
import { eventLog } from "../store/index.js";
import { SnapshotLocation } from "../store/project-snapshots.js";
import { builtInExtensions, type Catalogue } from "./catalogue.js";
import type { ServerOptions } from "./index.js";
import { acquireLock } from "./lock.js";
import { type Outcome, refuse } from "./refusals.js";
import { safeMessage } from "./task-reports.js";
import { openTelemetry, type Telemetry } from "./telemetry.js";

export const PROJECT = "^[a-z0-9][a-z0-9-]{0,62}$";
const NAME = new RegExp(PROJECT);

export type Project = {
	readonly project: string;
	readonly workdir: string;
	readonly extensions: readonly string[];
};
export type ProjectView = Project & { readonly missing: readonly string[] };
export type OpenProject = {
	readonly name: string;
	readonly directory: string;
	readonly store: Store;
	readonly registry: Registry;
	readonly log: ConversationId;
	readonly telemetry: Telemetry | undefined;
	record: Project;
};
type Opened = {
	readonly name: string;
	readonly directory: string;
	readonly store: Store;
	readonly registry: Registry;
	readonly telemetry: Telemetry | undefined;
	readonly selection: { defaults: Extension[] };
	readonly lock: { release(): void };
};

const ProjectDoc = defineDoc<JsonObject>({
	kind: "tau.project",
	version: 1,
	scope: "session",
	initial: () => ({}),
	checkpointWhen: () => false,
});
const checkProject = compile(
	obj({ project: str(), workdir: str(), extensions: arr(str()) }),
);
const same = (a: Project, b: Project) =>
	a.project === b.project &&
	a.workdir === b.workdir &&
	a.extensions.length === b.extensions.length &&
	a.extensions.every((name, i) => name === b.extensions[i]);

async function readProject(store: Store): Promise<Project | undefined> {
	const stored = await store.harness.snapshot(ProjectDoc, context);
	return checkProject.check(stored) ? stored : undefined;
}
async function shut(opened: Opened) {
	try {
		await opened.store.harness.close(context);
	} finally {
		await opened.telemetry?.close();
		opened.lock.release();
	}
}

/** The catalogue under `projects/`, one lock, store, and registry for each, and each project's default selection. */
export class Projects {
	readonly skipped: { project: string; reason: string }[] = [];
	readonly #root: string;
	readonly #options: ServerOptions;
	catalogue: Catalogue;
	readonly #open = new Map<
		string,
		OpenProject & { selection: Opened["selection"]; lock: Opened["lock"] }
	>();
	readonly #queues = new Map<string, Promise<unknown>>();
	readonly #joined = new Set<(project: OpenProject) => void>();

	constructor(options: ServerOptions, catalogue: Catalogue) {
		this.#root = path.join(options.home, "projects");
		this.#options = options;
		this.catalogue = catalogue;
	}

	async start(): Promise<void> {
		const catalogue = this.catalogue;
		const names = await readdir(this.#root).catch((error) => {
			if (error.code === "ENOENT") return [];
			throw error;
		});
		for (const name of names.sort()) {
			if (!NAME.test(name)) {
				this.skipped.push({ project: name, reason: "not a project name" });
				continue;
			}
			const opened = await this.#openDirectory(name);
			const found = await readProject(opened.store).catch(async (error) => {
				await shut(opened);
				throw error;
			});
			if (found === undefined || found.project !== name) {
				await shut(opened);
				this.skipped.push({
					project: name,
					reason:
						found === undefined
							? "its store holds no Project"
							: `its store belongs to ${found.project}`,
				});
				continue;
			}
			await this.#finish(opened, found, catalogue);
		}
	}

	get(name: string): OpenProject | undefined {
		return this.#open.get(name);
	}

	all() {
		return [...this.#open.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
	}

	list(): ProjectView[] {
		return this.all().map((open) => this.view(open.record));
	}

	view(record: Project, catalogue = this.catalogue): ProjectView {
		return {
			project: record.project,
			workdir: record.workdir,
			extensions: [...record.extensions],
			missing: record.extensions.filter(
				(name) => catalogue.get(name) === undefined,
			),
		};
	}

	bind(
		input: Project,
		catalogue: Catalogue,
	): Promise<Outcome<{ project: ProjectView; repeated: boolean }>> {
		return this.#serial(input.project, async () => {
			const known = this.#open.get(input.project);
			if (known !== undefined)
				return this.#compare(known.record, input, catalogue);
			const opened = await this.#openDirectory(input.project);
			try {
				const found = await readProject(opened.store);
				if (found !== undefined && !same(found, input)) {
					await shut(opened);
					return this.#compare(found, input, catalogue);
				}
				if (found === undefined) {
					await opened.store.harness.commit(async (tx) => {
						Object.assign(await tx.doc(ProjectDoc), {
							project: input.project,
							workdir: input.workdir,
							extensions: [...input.extensions],
						});
					}, context);
				}
				const open = await this.#finish(opened, input, catalogue);
				for (const join of this.#joined) join(open);
				return {
					result: {
						project: this.view(input, catalogue),
						repeated: found !== undefined,
					},
				};
			} catch (error) {
				if (!this.#open.has(input.project)) await shut(opened).catch(() => {});
				throw error;
			}
		});
	}

	addExtensions(
		name: string,
		names: readonly string[],
		catalogue: Catalogue,
	): Promise<ProjectView> {
		return this.#serial(name, async () => {
			const open = this.#open.get(name);
			if (open === undefined) throw new Error(`${name} is not open`);
			const added = [...new Set(names)].filter(
				(n) => !open.record.extensions.includes(n),
			);
			if (added.length > 0) {
				const extensions = [...open.record.extensions, ...added];
				await open.store.harness.commit(async (tx) => {
					(await tx.doc(ProjectDoc)).extensions = [...extensions];
				}, context);
				open.record = { ...open.record, extensions };
				this.#install(open, catalogue);
			}
			return this.view(open.record, catalogue);
		});
	}

	removeExtensions(
		name: string,
		names: readonly string[],
		catalogue: Catalogue,
	): Promise<ProjectView> {
		return this.#serial(name, async () => {
			const open = this.#open.get(name);
			if (open === undefined) throw new Error(`${name} is not open`);
			const previous = open.record.extensions;
			const requested = new Set(names);
			const extensions = previous.filter((n) => !requested.has(n));
			if (extensions.length < previous.length) {
				await open.store.harness.commit(async (tx) => {
					(await tx.doc(ProjectDoc)).extensions = [...extensions];
				}, context);
				open.record = { ...open.record, extensions };
				for (const n of previous) {
					if (!requested.has(n) || builtInExtensions.some((e) => e.name === n))
						continue;
					const extension = open.registry.snapshot().extension(n);
					if (extension !== undefined) open.registry.uninstall(extension);
				}
				open.selection.defaults = catalogue.defaults(open.record.extensions);
			}
			return this.view(open.record, catalogue);
		});
	}

	/** Calls `join` for each project that a later `bind` opens, until the returned function is called. */
	onBind(join: (project: OpenProject) => void): () => void {
		this.#joined.add(join);
		return () => this.#joined.delete(join);
	}

	publish(
		catalogue: Catalogue,
		found: ReadonlySet<string>,
		reaching: (project: string, extension: string) => void,
	): Map<string, string[]> {
		const installed = new Map<string, string[]>();
		for (const open of this.all()) {
			for (const name of open.record.extensions) {
				if (!found.has(name)) continue;
				const loaded = catalogue.get(name);
				if (loaded === undefined) continue;
				reaching(open.name, name);
				open.registry.install(loaded.module.extension);
				const projects = installed.get(name) ?? [];
				projects.push(open.name);
				installed.set(name, projects);
			}
			open.selection.defaults = catalogue.defaults(open.record.extensions);
		}
		this.catalogue = catalogue;
		return installed;
	}

	async close(): Promise<void> {
		const open = [...this.#open.values()];
		this.#open.clear();
		for (const project of open) await shut(project);
	}

	#compare(
		stored: Project,
		input: Project,
		catalogue: Catalogue,
	): Outcome<{ project: ProjectView; repeated: boolean }> {
		return same(stored, input)
			? { result: { project: this.view(stored, catalogue), repeated: true } }
			: refuse("conflict", `${input.project} is bound with other fields.`, {
					project: this.view(stored, catalogue),
				});
	}

	#serial<T>(name: string, work: () => Promise<T>): Promise<T> {
		const next = (this.#queues.get(name) ?? Promise.resolve()).then(work);
		this.#queues.set(
			name,
			next.catch(() => {}),
		);
		return next;
	}

	async #openDirectory(name: string): Promise<Opened> {
		const directory = path.join(this.#root, name);
		await mkdir(directory, { recursive: true });
		const lock = acquireLock(path.join(directory, "store.lock"));
		const telemetry = await openTelemetry(
			path.join(directory, "telemetry.sqlite"),
			name,
		);
		try {
			const registry = createRegistry();
			const selection: Opened["selection"] = { defaults: [] };
			const { models, env, now } = this.#options;
			const storage = await (this.#options.storage ?? openNodeSqliteStorage)(
				path.join(directory, "store.sqlite"),
			);
			const store = await openStore(
				storage,
				{
					models,
					registry,
					onReport: (report) => {
						if (
							report.kind === "migration_failed" ||
							report.kind === "task_outdated"
						)
							process.stderr.write(
								`tau: ${report.kind} ${name} task=${report.task.id} kind=${report.task.kind}: ${safeMessage(report.error)}\n`,
							);
					},
					settings: () => ({ extensions: selection.defaults }),
					...(telemetry === undefined ? {} : { telemetry: telemetry.adapter }),
					...(env === undefined ? {} : { env }),
					...(now === undefined ? {} : { now }),
				},
				context,
			);
			return { name, directory, store, registry, selection, lock, telemetry };
		} catch (error) {
			await telemetry?.close();
			lock.release();
			throw error;
		}
	}

	async #finish(opened: Opened, record: Project, catalogue: Catalogue) {
		const log = await opened.store.harness.commit(async (tx) => {
			const location = await tx.doc(SnapshotLocation);
			if (location.directory !== opened.directory)
				location.directory = opened.directory;
			return eventLog(tx);
		}, context);
		const open = { ...opened, log, record };
		for (const extension of builtInExtensions)
			opened.registry.install(extension);
		this.#install(open, catalogue);
		opened.store.harness.resume();
		this.#open.set(opened.name, open);
		return open;
	}

	#install(open: Opened & { record: Project }, catalogue: Catalogue) {
		const installed = open.registry.snapshot();
		for (const { module } of catalogue.selected(open.record.extensions))
			if (installed.extension(module.extension.name) === undefined)
				open.registry.install(module.extension);
		open.selection.defaults = catalogue.defaults(open.record.extensions);
	}
}
