import type { ToolExecutionResult } from "@earendil-works/pi-durable";
import { int, opt, str } from "@earendil-works/pi-schema";
import { PROJECT } from "./project-binding.js";
import type { Projects } from "./projects.js";
import type { StructuralQueue } from "./structural.js";
import { MAX_OBSERVATION_PAGE } from "./workflow-contract.js";

export type ObservationHost = {
	readonly projects: Projects;
	readonly structural: StructuralQueue;
};

export const observationName = str({ pattern: PROJECT });
export const observationLimit = opt(
	int({ minimum: 1, maximum: MAX_OBSERVATION_PAGE }),
);
export const observationOffset = opt(
	int({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
);
export const OBSERVATION_DEFAULT = 20;

export function observedPage<T>(
	items: readonly T[],
	limit = OBSERVATION_DEFAULT,
	cursor = 0,
) {
	return {
		items: items.slice(cursor, cursor + limit),
		...(cursor + limit < items.length ? { next: cursor + limit } : {}),
	};
}

export const unavailableProject = () =>
	observationError("This project is not available in this scope.");
export const observationError = (text: string): ToolExecutionResult => ({
	isError: true,
	output: [{ type: "text", text }],
});
export function observationResult(value: unknown): ToolExecutionResult {
	const text = JSON.stringify(value);
	// Return complete JSON or no page, never a truncated record or continuation.
	return Buffer.byteLength(text) <= 48 * 1024
		? { output: [{ type: "text", text }] }
		: observationError(
				"The result is too large. Request fewer items or a shorter record.",
			);
}

/** Resolve live selections after earlier binds/reloads. Do not pass storage or extension errors to the model. */
export async function observe(
	host: ObservationHost,
	read: () => ToolExecutionResult | Promise<ToolExecutionResult>,
) {
	try {
		const outcome = await host.structural.run(async () => ({
			result: await read(),
		}));
		return "result" in outcome
			? outcome.result
			: observationError("The server is stopping.");
	} catch {
		return observationError("Could not read this observation.");
	}
}
