import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ModelRef } from "@earendil-works/pi-durable";

export const thinkingLevels = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
] as const satisfies readonly ModelThinkingLevel[];

export function modelRef(value: string): ModelRef | undefined {
	const cut = value.indexOf("/");
	return cut <= 0
		? undefined
		: { provider: value.slice(0, cut), modelId: value.slice(cut + 1) };
}

export function parseModelChoice(
	value: string,
): { model: ModelRef; thinkingLevel: ModelThinkingLevel | null } | undefined {
	const colon = value.lastIndexOf(":");
	const suffix = colon < 0 ? "" : value.slice(colon + 1);
	const thinkingLevel =
		thinkingLevels.find((level) => level === suffix) ?? null;
	const model = modelRef(
		thinkingLevel === null ? value : value.slice(0, colon),
	);
	return model === undefined ? undefined : { model, thinkingLevel };
}
