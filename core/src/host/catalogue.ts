import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { MutableModels, Provider } from "@earendil-works/pi-ai";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { defineExtension, type Extension } from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import type { ExtensionModule } from "./index.js";
import type { Options } from "./options.js";

export const Codemode = createCodemodeExtension({
	sandbox: new CodemodeSandbox(),
});

export const AgentsMd = defineExtension({
	name: "agents-md",
	sections: [
		{
			key: "agents-md",
			render({ agent }) {
				if (!agent.cwd) return undefined;
				try {
					const text = readFileSync(join(agent.cwd, "AGENTS.md"), "utf8");
					return `# Project AGENTS.md\n\n${text}`;
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code === "ENOENT")
						return undefined;
					throw error;
				}
			},
		},
	],
});

export const builtInExtensions: readonly Extension[] = [
	CodingTools,
	Codemode,
	AgentsMd,
];

export type Loaded = {
	readonly module: ExtensionModule;
	readonly options: Options | undefined;
	readonly providers: readonly Provider[];
};

export class Catalogue {
	readonly #entries: Readonly<Record<string, Loaded>>;

	constructor(entries: Readonly<Record<string, Loaded>>) {
		this.#entries = Object.freeze(
			Object.fromEntries(
				Object.entries(entries).map(([name, loaded]) => [
					name,
					Object.freeze(loaded),
				]),
			),
		);
		Object.freeze(this);
	}

	get(name: string): Loaded | undefined {
		return Object.hasOwn(this.#entries, name) ? this.#entries[name] : undefined;
	}

	entries(): readonly (readonly [string, Loaded])[] {
		return Object.entries(this.#entries);
	}

	providers(): readonly Provider[] {
		return this.entries().flatMap(([, { providers }]) => providers);
	}

	selected(names: readonly string[]): readonly Loaded[] {
		return names.flatMap((name) => {
			const loaded = this.get(name);
			return loaded === undefined ? [] : [loaded];
		});
	}

	defaults(names: readonly string[]) {
		return [
			...builtInExtensions,
			...this.selected(names)
				.filter(({ module }) => module.entry === undefined)
				.map(({ module }) => module.extension),
		];
	}
}

export function reconcileProviders(
	models: MutableModels,
	previous: readonly Provider[],
	next: readonly Provider[],
): void {
	const nextIds = new Set(next.map(({ id }) => id));
	for (const provider of previous)
		if (
			!nextIds.has(provider.id) &&
			models.getProvider(provider.id) === provider
		)
			models.deleteProvider(provider.id);
	const owned = new Set(previous);
	for (const provider of next) {
		const registered = models.getProvider(provider.id);
		if (
			registered !== provider &&
			(registered === undefined || owned.has(registered))
		)
			models.setProvider(provider);
	}
}
