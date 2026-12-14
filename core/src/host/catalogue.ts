import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { MutableModels, Provider } from "@earendil-works/pi-ai";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import {
	type AgentChange,
	defineExtension,
	type Extension,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { Dispatch } from "./dispatch-names.js";
import type { ExtensionModule } from "./index.js";
import { Memory } from "./memory.js";
import type { Options } from "./options.js";

export type ToolPrompt = {
	readonly promptSnippet?: string;
	readonly promptGuidelines?: readonly string[];
};

const toolGuidance = new Map<string, ToolPrompt>([
	[
		"read",
		{
			promptSnippet: "Read file contents",
			promptGuidelines: ["Use read to examine files instead of cat or sed."],
		},
	],
	["bash", { promptSnippet: "Execute bash commands (ls, grep, find, etc.)" }],
	[
		"edit",
		{
			promptSnippet:
				"Make precise file edits with exact text replacement, including multiple disjoint edits in one call",
			promptGuidelines: [
				"Use edit for targeted changes. Batch changes to one file in a single call.",
				"Each edits[].oldText must exactly and uniquely match the original file. Keep matches short and non-overlapping; merge nearby changes without including large unchanged regions.",
			],
		},
	],
	[
		"write",
		{
			promptSnippet: "Create or overwrite files",
			promptGuidelines: ["Use write only for new files or complete rewrites."],
		},
	],
	[
		"codemode",
		{
			promptSnippet: "Run JavaScript that calls other tools",
			promptGuidelines: [
				"Use codemode to batch independent tool calls (Promise.allSettled), chain them, or filter large output, instead of many separate calls.",
			],
		},
	],
]);

const SystemPrompt = defineExtension<ToolRegistration & ToolPrompt>({
	name: "system-prompt",
	sections: [
		{
			key: "system-prompt",
			tag: false,
			render({ agent }) {
				const names = new Set(agent.tools.map(({ name }) => name));
				const snippets: string[] = [];
				const rules = new Set<string>();
				if (
					names.has("bash") &&
					!["grep", "find", "ls"].some((name) => names.has(name))
				)
					rules.add("Use bash for file operations like ls, rg, find");
				for (const { name, promptSnippet, promptGuidelines } of agent.tools) {
					const guidance = toolGuidance.get(name);
					const owner =
						guidance &&
						agent.extensions.findLast(({ tools }) =>
							tools?.some((tool) => tool.name === name),
						);
					const fallback =
						owner === CodingTools || owner === Codemode ? guidance : undefined;
					const snippet = promptSnippet ?? fallback?.promptSnippet;
					if (snippet) snippets.push(`- ${name}: ${snippet}`);
					for (const rule of promptGuidelines ??
						fallback?.promptGuidelines ??
						[])
						rules.add(rule);
				}
				rules.add("Be concise in your responses");
				rules.add("Show file paths clearly when working with files");
				return [
					"You are a coding assistant running inside Tau, an agent host. Help users inspect files, run commands, and modify code.",
					"",
					"<tools>",
					...(snippets.length > 0 ? snippets : ["(none)"]),
					"Additional tools may be available.",
					"</tools>",
					"",
					"<rules>",
					...[...rules].map((rule) => `- ${rule}`),
					"</rules>",
					...(agent.cwd ? ["", "<cwd>", agent.cwd, "</cwd>"] : []),
				].join("\n");
			},
		},
	],
});

export const Codemode = createCodemodeExtension({
	sandbox: new CodemodeSandbox(),
});

const AgentsMd = defineExtension({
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
	SystemPrompt,
	CodingTools,
	Codemode,
	AgentsMd,
	Memory,
	Dispatch,
];

export function isBuiltInExtension(name: string): boolean {
	return builtInExtensions.some((extension) => extension.name === name);
}

const requiredExtensions = [SystemPrompt, Codemode, AgentsMd];
const requiredTools = Codemode.tools ?? [];

function withoutNames<T extends { readonly name: string }>(
	items: readonly T[],
	excluded: readonly { readonly name: string }[],
): T[] {
	return items.filter(
		({ name }) => !excluded.some((item) => item.name === name),
	);
}

function keepCodemodeTools<
	Edit extends { readonly remove?: readonly ToolRegistration[] },
>(
	selection: readonly ToolRegistration[] | Edit,
): readonly ToolRegistration[] | Edit {
	if ("length" in selection)
		return [...selection, ...withoutNames(requiredTools, selection)];
	return selection.remove === undefined
		? selection
		: { ...selection, remove: withoutNames(selection.remove, requiredTools) };
}

export function withRequiredBuiltIns(change: AgentChange): AgentChange {
	const { extensions, tools, modelTools } = change;
	let selected = extensions;
	if (extensions != null) {
		if ("length" in extensions) {
			selected = [
				SystemPrompt,
				...withoutNames([Codemode, AgentsMd], extensions),
				...withoutNames(extensions, [SystemPrompt]),
			];
		} else if (extensions.remove !== undefined) {
			selected = {
				...extensions,
				remove: withoutNames(extensions.remove, requiredExtensions),
			};
		}
	}
	return {
		...change,
		...(selected === undefined ? {} : { extensions: selected }),
		...(tools == null ? {} : { tools: keepCodemodeTools(tools) }),
		...(modelTools == null
			? {}
			: { modelTools: keepCodemodeTools(modelTools) }),
	};
}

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
