import type { Models, Provider as PiProvider } from "@earendil-works/pi-ai";
import { createRegistry } from "@earendil-works/pi-durable";
import { builtInExtensions, Catalogue, type Loaded } from "./catalogue.js";
import { DELIVERY_KIND, dispatchToolNames } from "./dispatch-names.js";
import type { ExtensionModule, Provider } from "./index.js";
import { Options } from "./options.js";
import { PROJECT } from "./project-binding.js";
import { checkViewDescription } from "./workflow-contract.js";

export type ExtensionFailure = {
	readonly name: string;
	readonly path?: string;
	readonly stage: string;
	readonly error: unknown;
};

export type ExtensionScan = {
	readonly modules: Readonly<Record<string, unknown>>;
	readonly failures: readonly ExtensionFailure[];
};

export type ExtensionSource = () => ExtensionScan | Promise<ExtensionScan>;

const object = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const nameRule = new RegExp(PROJECT);

function check(name: string, value: unknown): ExtensionModule {
	if (
		!nameRule.test(name) ||
		builtInExtensions.some((extension) => extension.name === name)
	)
		throw new Error(`Invalid extension name ${name}`);
	if (!object(value) || !object(value.extension))
		throw new Error("The extension export must be an object");
	if (value.extension.name !== name)
		throw new Error(
			`Expected extension.name ${name}, found ${String(value.extension.name)}`,
		);
	if (value.options !== undefined) {
		const options = value.options;
		if (
			!object(options) ||
			!object(options.schema) ||
			options.schema.type !== "object" ||
			options.schema.additionalProperties !== false ||
			typeof options.get !== "function" ||
			typeof options.set !== "function"
		)
			throw new Error(
				"Options require a closed object schema and callable get and set",
			);
		if (options.check !== undefined && typeof options.check !== "function")
			throw new Error("Options check must be a function");
	}
	if (
		value.entry !== undefined &&
		!object(value.entry) &&
		typeof value.entry !== "function"
	)
		throw new Error("The entry export must be an object or function");
	const view = value.workflowView;
	if (
		view !== undefined &&
		(value.entry === undefined ||
			!object(view) ||
			typeof view.description !== "string" ||
			!checkViewDescription.check(view.description) ||
			view.description.trim() === "" ||
			typeof view.page !== "function" ||
			typeof view.detail !== "function")
	)
		throw new Error(
			"workflowView requires a workflow, a description, and callable page and detail",
		);
	if (
		value.startFromReference !== undefined &&
		(value.entry === undefined ||
			typeof value.startFromReference !== "function")
	)
		throw new Error("startFromReference must be a function on a workflow");
	const telemetry = value.telemetry;
	if (
		telemetry !== undefined &&
		(!object(telemetry) ||
			!Number.isFinite(telemetry.version) ||
			!object(telemetry.spans) ||
			(telemetry.metrics !== undefined && !object(telemetry.metrics)) ||
			[
				...Object.keys(telemetry.spans),
				...Object.keys(telemetry.metrics ?? {}),
			].some((key) => !key.startsWith(`${name}.`)))
	)
		throw new Error(
			`Telemetry requires a numeric version and span and metric names prefixed with ${name}.`,
		);
	return value as ExtensionModule;
}

function checkProvider(value: unknown, index: number): Provider {
	if (!object(value))
		throw new Error(`Provider at index ${index} must be an object`);
	const { id, name, auth, getModels, stream, streamSimple } = value;
	const label =
		typeof id === "string" && id !== ""
			? `Provider ${id}`
			: `Provider at index ${index}`;
	if (typeof id !== "string" || id === "" || id.includes("/"))
		throw new Error(`${label} id must be a non-empty string without "/"`);
	if (typeof name !== "string")
		throw new Error(`${label} name must be a string`);
	if (!object(auth)) throw new Error(`${label} auth must be an object`);
	const { apiKey } = auth;
	if (!object(apiKey))
		throw new Error(`${label} auth.apiKey must be an object`);
	const { name: authName, resolve } = apiKey;
	if (typeof authName !== "string")
		throw new Error(`${label} auth.apiKey.name must be a string`);
	if (typeof resolve !== "function")
		throw new Error(`${label} auth.apiKey.resolve must be a function`);
	if (typeof getModels !== "function")
		throw new Error(`${label} getModels must be a function`);
	if (typeof stream !== "function")
		throw new Error(`${label} stream must be a function`);
	if (typeof streamSimple !== "function")
		throw new Error(`${label} streamSimple must be a function`);

	return {
		id,
		name,
		auth: { apiKey: { name: authName, resolve: resolve.bind(apiKey) } },
		getModels: getModels.bind(value),
		stream: stream.bind(value),
		streamSimple: streamSimple.bind(value),
	};
}

function checkProviders(
	value: unknown,
	owners: ReadonlyMap<string, string | null>,
): readonly Provider[] {
	if (!Array.isArray(value)) throw new Error("Providers must be an array");
	const providers = new Map<string, Provider>();
	for (const [index, valueAtIndex] of value.entries()) {
		const provider = checkProvider(valueAtIndex, index);
		const { id } = provider;
		if (providers.has(id)) throw new Error(`Provider ${id} is exported twice`);
		const owner = owners.get(id);
		if (owner === null)
			throw new Error(`Provider ${id} is already registered by the launcher`);
		if (owner !== undefined)
			throw new Error(
				`Provider ${id} is already installed by extension ${owner}`,
			);
		providers.set(id, provider);
	}
	return [...providers.values()];
}

export async function loadExtensions(
	source: ExtensionSource,
	models: Models,
	previousProviders: readonly PiProvider[] = [],
) {
	const found = await source();
	const failures = [...found.failures];
	const entries: Record<string, Loaded> = Object.create(null);
	const current = () => models;
	const registry = createRegistry();
	for (const extension of builtInExtensions) registry.install(extension);
	const taskOwners = new Map<string, string>();
	const providerOwners = new Map<string, string | null>();
	const owned = new Set(previousProviders);
	for (const provider of models.getProviders())
		if (!owned.has(provider)) providerOwners.set(provider.id, null);
	for (const name of Object.keys(found.modules).sort()) {
		const value = found.modules[name];
		let stage = "shape";
		try {
			const module = check(name, value);
			stage = "providers";
			const factory = module.providers;
			if (factory !== undefined && typeof factory !== "function")
				throw new Error("The providers export must be a function");
			const providers =
				factory === undefined
					? []
					: checkProviders(
							factory({ getModels: (provider) => models.getModels(provider) }),
							providerOwners,
						);
			stage = "options";
			const contract =
				module.options === undefined
					? undefined
					: new Options(module.options, current);
			stage = "install";
			const tasks = (module.extension.tasks ?? []).map(
				(task) => task.definition.name,
			);
			if (tasks.includes(DELIVERY_KIND))
				throw new Error(`Task ${DELIVERY_KIND} is reserved by the host.`);
			const shadowed = module.extension.tools?.find(({ name }) =>
				dispatchToolNames.has(name),
			);
			if (shadowed !== undefined)
				throw new Error(`Tool ${shadowed.name} is reserved by the host.`);
			const shared = tasks.find((task) => taskOwners.has(task));
			if (shared !== undefined)
				throw new Error(
					`Task ${shared} of extension ${name} is already installed by extension ${taskOwners.get(shared)}`,
				);
			registry.install(module.extension);
			for (const task of tasks) taskOwners.set(task, name);
			for (const { id } of providers) providerOwners.set(id, name);
			entries[name] = { module, options: contract, providers };
		} catch (error) {
			failures.push({ name, stage, error });
		}
	}
	for (const failure of failures) {
		const message =
			failure.error instanceof Error
				? failure.error.message
				: String(failure.error);
		process.stderr.write(
			`tau: extension ${failure.name}${failure.path === undefined ? "" : ` ${failure.path}`} [${failure.stage}]: ${message.split(/[\r\n]/, 1)[0]}\n`,
		);
	}
	return { catalogue: new Catalogue(entries), failures };
}
