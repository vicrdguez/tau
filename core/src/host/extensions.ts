import type {
	ApiKeyAuth,
	Models,
	OAuthAuth,
	Provider,
	ProviderAuth,
} from "@earendil-works/pi-ai";
import { createRegistry } from "@earendil-works/pi-durable";
import { builtInExtensions, Catalogue, type Loaded } from "./catalogue.js";
import type { ExtensionModule } from "./index.js";
import { Options } from "./options.js";
import { PROJECT } from "./projects.js";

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
	}
	if (
		value.entry !== undefined &&
		!object(value.entry) &&
		typeof value.entry !== "function"
	)
		throw new Error("The entry export must be an object or function");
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

type Field = { readonly optional?: true } & (
	| { readonly kind: string; accepts(value: unknown): boolean }
	| {
			readonly fields: Readonly<Record<string, Field>>;
			readonly requireOne?: readonly string[];
	  }
);

type Shape<T> = {
	[K in keyof T]-?: Field &
		(undefined extends T[K] ? { optional: true } : { optional?: never });
};

const text = {
	kind: "a string",
	accepts: (v: unknown) => typeof v === "string",
};
const callable = {
	kind: "a function",
	accepts: (v: unknown) => typeof v === "function",
};
const optionalCallable = { ...callable, optional: true } as const;
const providerShape = {
	id: {
		kind: 'a non-empty string without "/"',
		accepts: (v: unknown) =>
			typeof v === "string" && v.length > 0 && !v.includes("/"),
	},
	name: text,
	baseUrl: { ...text, optional: true },
	headers: {
		kind: "an object with string or null values",
		accepts: (v: unknown) =>
			object(v) &&
			Object.values(v).every(
				(header) => typeof header === "string" || header === null,
			),
		optional: true,
	},
	auth: {
		requireOne: ["apiKey", "oauth"],
		fields: {
			apiKey: {
				optional: true,
				fields: {
					name: text,
					resolve: callable,
					login: optionalCallable,
					check: optionalCallable,
				} satisfies Shape<ApiKeyAuth>,
			},
			oauth: {
				optional: true,
				fields: {
					name: text,
					login: callable,
					refresh: callable,
					toAuth: callable,
					isSubscription: {
						kind: "a boolean",
						accepts: (v: unknown) => typeof v === "boolean",
						optional: true,
					},
					loginLabel: { ...text, optional: true },
				} satisfies Shape<OAuthAuth>,
			},
		} satisfies Shape<ProviderAuth>,
	},
	getModels: callable,
	getAllModels: optionalCallable,
	refreshModels: optionalCallable,
	refreshModelsAuth: {
		kind: '"credential" or "configured"',
		accepts: (v: unknown) => v === "credential" || v === "configured",
		optional: true,
	},
	filterModels: optionalCallable,
	filterAllModels: optionalCallable,
	stream: callable,
	streamSimple: callable,
	fetchDeferred: optionalCallable,
	cancelDeferred: optionalCallable,
	generateImages: optionalCallable,
	classify: optionalCallable,
} satisfies Shape<Provider>;

function checkFields(
	label: string,
	value: Record<string, unknown>,
	fields: Readonly<Record<string, Field>>,
	prefix = "",
) {
	for (const [name, field] of Object.entries(fields)) {
		const member = value[name];
		if (member === undefined && field.optional) continue;
		const path = `${prefix}${name}`;
		if ("fields" in field) {
			if (!object(member))
				throw new Error(`${label} ${path} must be an object`);
			const { requireOne } = field;
			if (
				requireOne !== undefined &&
				!requireOne.some((key) => member[key] !== undefined)
			)
				throw new Error(
					`${label} ${path} must be an object with ${requireOne.join(" or ")}`,
				);
			checkFields(label, member, field.fields, `${path}.`);
		} else if (!field.accepts(member)) {
			throw new Error(`${label} ${path} must be ${field.kind}`);
		}
	}
}

function checkProviders(
	value: unknown,
	owners: ReadonlyMap<string, string | null>,
): ReadonlySet<string> {
	const ids = new Set<string>();
	if (!Array.isArray(value)) throw new Error("Providers must be an array");
	for (const [index, provider] of value.entries()) {
		if (!object(provider))
			throw new Error(`Provider at index ${index} must be an object`);
		const label =
			typeof provider.id === "string" && provider.id !== ""
				? `Provider ${provider.id}`
				: `Provider at index ${index}`;
		checkFields(label, provider, providerShape);
		const id = provider.id as string;
		if (ids.has(id)) throw new Error(`Provider ${id} is exported twice`);
		const owner = owners.get(id);
		if (owner === null)
			throw new Error(`Provider ${id} is already registered by the launcher`);
		if (owner !== undefined)
			throw new Error(
				`Provider ${id} is already installed by extension ${owner}`,
			);
		ids.add(id);
	}
	return ids;
}

export async function loadExtensions(
	source: ExtensionSource,
	models: Models,
	ownedProviderIds: ReadonlySet<string>,
) {
	const found = await source();
	const failures = [...found.failures];
	const entries: Record<string, Loaded> = Object.create(null);
	const current = () => models;
	const registry = createRegistry();
	for (const extension of builtInExtensions) registry.install(extension);
	const taskOwners = new Map<string, string>();
	const providerOwners = new Map<string, string | null>();
	for (const { id } of models.getProviders())
		if (!ownedProviderIds.has(id)) providerOwners.set(id, null);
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
					: factory({ getModels: (provider) => models.getModels(provider) });
			const providerIds = checkProviders(providers, providerOwners);
			stage = "options";
			const contract =
				module.options === undefined
					? undefined
					: new Options(module.options, current);
			stage = "install";
			const tasks = (module.extension.tasks ?? []).map(
				(task) => task.definition.name,
			);
			const shared = tasks.find((task) => taskOwners.has(task));
			if (shared !== undefined)
				throw new Error(
					`Task ${shared} of extension ${name} is already installed by extension ${taskOwners.get(shared)}`,
				);
			registry.install(module.extension);
			for (const task of tasks) taskOwners.set(task, name);
			for (const id of providerIds) providerOwners.set(id, name);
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
