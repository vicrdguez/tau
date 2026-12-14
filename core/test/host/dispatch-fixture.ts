import {
	defineDoc,
	defineEntry,
	defineExtension,
	defineTask,
} from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import type { DecisionInput, ExtensionModule } from "tau";

export const privateError = "private fixture credentials";
export const Claims = defineDoc<{ taken: boolean }>({
	kind: "relay.claims",
	version: 1,
	scope: "session",
	checkpointWhen: () => false,
	initial: () => ({ taken: false }),
});
export const Settings = defineDoc({
	kind: "relay.options",
	version: 1,
	scope: "session",
	checkpointWhen: () => false,
	initial: () => ({ label: "unset" }),
});
export const Basis = defineEntry<{ text: string }>("relay.note");
export const Review = defineTask({
	name: "relay.review",
	version: 1,
	initial: (_: DecisionInput<"ok">) => ({ phase: "run" as const }),
	phases: {
		async run(_, runtime, c) {
			await runtime.commit(
				() => ({
					status: "terminal",
					outcome: { status: "completed", result: null },
				}),
				c,
			);
		},
	},
	async abort(_, runtime, c) {
		await runtime.commit(
			() => ({ status: "terminal", outcome: { status: "aborted" } }),
			c,
		);
	},
});

export const relay = {
	extension: defineExtension({ name: "relay", tasks: [Review] }),
	async entry(tx) {
		return {
			model: { provider: "faux", modelId: "b" },
			thinkingLevel: "low",
			instructions: `Destination configuration: ${(await tx.doc(Settings)).label}`,
		};
	},
	options: {
		schema: obj({ label: str() }),
		async get(tx) {
			return { label: (await tx.doc(Settings)).label };
		},
		async set(tx, value) {
			if (typeof value.label === "string")
				(await tx.doc(Settings)).label = value.label;
		},
		check: (value) =>
			value.label === "unset"
				? [{ path: "/label", message: privateError }]
				: [],
	},
	workflowView: {
		description: "Relay filings",
		async page() {
			return { items: [{ key: "2", summary: "A filing", startKey: "2:19" }] };
		},
		async detail(_, key) {
			return key === "2"
				? { text: "Full filing evidence", startKey: "2:19" }
				: undefined;
		},
	},
	async startFromReference(tx, { reference, prompt }) {
		if (reference.key === "broken") throw new Error(privateError);
		if (reference.key === "large-filing")
			return { kind: "ready", prompt: "\u{1F30A}".repeat(270_000) };
		if (reference.key === "claim-error")
			return {
				kind: "ready",
				prompt: "Never deliver this",
				claim: async (tx) => {
					(await tx.doc(Claims)).taken = true;
					throw new Error(privateError);
				},
			};
		if (reference.key !== "2:19")
			return { kind: "refused", message: "Unknown or stale filing." };
		const claims = await tx.doc(Claims);
		if (claims.taken)
			return { kind: "refused", message: "Filing already taken." };
		return {
			kind: "ready",
			prompt: `Full filing evidence\n${prompt ?? ""}`,
			claim: () => {
				claims.taken = true;
			},
		};
	},
} satisfies ExtensionModule;
