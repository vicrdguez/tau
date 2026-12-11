import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
	type AgentChange,
	type ConversationId,
	type ConversationOwnership,
	configure,
	defineDoc,
	type JsonObject,
	type ModelRef,
	type TaskRuntime,
	type Tx,
} from "@earendil-works/pi-durable";
import { compile, type Schema } from "@earendil-works/pi-schema";
import { withRequiredBuiltIns } from "../host/catalogue.js";
import type { OptionCheck } from "../host/index.js";
import { parseModelChoice } from "../host/model-choice.js";
import { fitName } from "../store/names.js";

export type RoleSettings = AgentChange & {
	readonly model: ModelRef;
	readonly extensions: NonNullable<AgentChange["extensions"]>;
};

export async function role(
	tx: Tx,
	settings: RoleSettings,
	ownership: ConversationOwnership,
): Promise<ConversationId> {
	const { id } = await tx.createConversation({ ownership });
	await configure(tx, id, withRequiredBuiltIns(settings));
	return id;
}

export function options<T extends JsonObject>(
	extension: string,
	schema: Schema<T>,
	check?: OptionCheck,
): {
	readonly schema: Schema<T>;
	readonly check?: (
		value: Readonly<Record<string, unknown>>,
	) => readonly { path: string; message: string }[];
	get(tx: Tx): Promise<Partial<T>>;
	set(tx: Tx, value: Partial<T>): Promise<void>;
	read(tx: Tx): Promise<T>;
} {
	const document = defineDoc<JsonObject>({
		kind: `${extension}.options`,
		version: 1,
		scope: "session",
		initial: () => ({}),
		checkpointWhen: () => false,
	});
	const validator = compile(schema);
	const defaults = Object.fromEntries(
		Object.entries(schema.properties as Record<string, Schema>)
			.filter(([, property]) => "default" in property)
			.map(([key, property]) => [key, property.default]),
	);
	// A document draft is a proxy. Return detached JSON, not the caller's mutable draft.
	const get = async (tx: Tx): Promise<Partial<T>> =>
		JSON.parse(JSON.stringify(await tx.doc(document)));
	return {
		schema,
		...(check === undefined ? {} : { check }),
		get,
		async set(tx, value) {
			const draft = await tx.doc(document);
			for (const key of Object.keys(draft)) delete draft[key];
			Object.assign(draft, value);
		},
		async read(tx) {
			const value = { ...structuredClone(defaults), ...(await get(tx)) };
			const errors = [...validator.errors(value), ...(check?.(value) ?? [])];
			if (errors.length) {
				throw new Error(
					`Options of ${extension} do not fit: ${JSON.stringify(errors)}`,
				);
			}
			return value as T;
		},
	};
}

const OPENING_ENTRIES = 20;

type NamingRuntime = Pick<
	TaskRuntime<unknown, unknown, unknown, object>,
	"entries" | "agent" | "models" | "now" | "signal"
>;

export async function proposeConversationName(
	runtime: NamingRuntime,
	context: Context,
	options?: { model?: ModelRef },
): Promise<string | undefined> {
	const opening = await runtime.entries(
		{ order: "ascending" },
		OPENING_ENTRIES,
		undefined,
		context,
	);
	// An admitted input may use an extension's entry kind instead of pi.user.
	const first = opening.items
		.flatMap((entry) => entry.model ?? [])
		.find((m) => m.role === "user");
	const content = first?.content;
	const leading =
		typeof content === "string"
			? content
			: content?.[0]?.type === "text"
				? content[0].text
				: "";
	const excerpt = [...leading].slice(0, 2000).join("");
	if (!excerpt.trim() || runtime.signal.aborted) return undefined;
	const ref = options?.model ?? (await runtime.agent(context)).model;
	if (!ref) return undefined;
	try {
		const model = runtime.models.getModel(ref.provider, ref.modelId);
		if (!model) return undefined;
		const timestamp = runtime.now();
		const reply = await runtime.models.completeSimple(
			model,
			{
				messages: [
					{
						role: "system",
						content:
							"Name the work described in the user message in three to seven words. Return only the label, without quotes.",
						timestamp,
					},
					{ role: "user", content: excerpt, timestamp },
				],
			},
			{ maxTokens: 48, maxRetries: 0, timeoutMs: 5000, signal: runtime.signal },
		);
		if (reply.stopReason !== "stop" || runtime.signal.aborted) return undefined;
		return (
			fitName(
				reply.content
					.flatMap((part) => (part.type === "text" ? [part.text] : []))
					.join(" "),
			) || undefined
		);
	} catch {
		return undefined;
	}
}

export function modelChoice(value: string): {
	model: ModelRef;
	thinkingLevel: ModelThinkingLevel | null;
} {
	const choice = parseModelChoice(value);
	if (choice === undefined) throw new Error(`Invalid model choice: ${value}`);
	return choice;
}

export function prose<const S extends readonly string[]>(
	directory: string,
	file: string,
	slots: S,
): (facts: { [K in S[number]]: string }) => string {
	const text = readFileSync(join(directory, file), "utf8");
	const pattern = /{{([^{}]*)}}/g;
	const found = new Set([...text.matchAll(pattern)].map((match) => match[1]));
	const declared = new Set(slots);
	if (found.size !== declared.size || slots.some((slot) => !found.has(slot))) {
		throw new Error(
			`Prose slots differ in ${file}: declared ${JSON.stringify(slots)}, found ${JSON.stringify([...found])}`,
		);
	}
	return (facts) =>
		text.replace(pattern, (_match, name: S[number]) => facts[name]);
}
