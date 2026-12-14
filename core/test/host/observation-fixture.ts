import assert from "node:assert/strict";
import {
	defineDoc,
	defineEntry,
	defineExtension,
	defineTask,
	defineTool,
	type EntryId,
} from "@earendil-works/pi-durable";
import { arr, obj, str } from "@earendil-works/pi-schema";
import {
	type DecisionInput,
	type ExtensionModule,
	qualifyWorkflowReference,
	request,
	type WorkflowInputData,
} from "tau";

export const secret = "sensitive fixture key";
export const privateDoc = "unpublished fixture document";
export const rawError = "private fixture failure payload";
export const RecordDoc = defineDoc({
	kind: "bulletin.records",
	version: 1,
	scope: "session",
	checkpointWhen: () => false,
	initial: () => ({
		headline: "",
		private: privateDoc,
		reads: 0,
		entry: 0 as EntryId,
	}),
});
const Bulletin = defineEntry<{ text: string }>("bulletin.published");
const Fault = defineTask({
	name: "bulletin.fault",
	version: 1,
	initial: (_: DecisionInput<"ok">) => ({ phase: "run" as const }),
	phases: {
		run: async () => {
			throw new Error(rawError);
		},
	},
	abort: async (_task, runtime, c) => {
		await runtime.commit(
			() => ({
				status: "terminal",
				outcome: { status: "aborted", reason: "stopped" },
			}),
			c,
		);
	},
});
export const seedRecords = defineTool({
	name: "seed_bulletin",
	description: "Publish fixture records",
	parameters: obj({ headline: str() }),
	async execute({ headline }, api, c) {
		await api.commit(async (tx) => {
			const doc = await tx.doc(RecordDoc);
			doc.headline = headline;
			doc.reads = 0;
			Object.assign(await tx.doc(Config), {
				label: "invalid",
				key: secret,
				channels: ["email", "web"],
				display: { prefix: "Updates" },
			});
			const basis = await tx.appendEntry(Bulletin, api.conversationId, {
				data: { text: privateDoc },
			});
			doc.entry = basis.id;
			const opened = await request(tx, {
				subject: "bulletin-next",
				title: "Publish again?",
				basis,
				choices: ["ok"],
				conversation: api.conversationId,
				then: Fault,
				requestedAt: 123,
			});
			await tx.createTask(
				Fault,
				{ decision: opened.id, choice: "ok" as const },
				{ ownership: { kind: "conversation" }, background: true },
			);
		}, c);
		const ref = await qualifyWorkflowReference(api, "bulletin", "issue:1", c);
		const submitted = {
			tauReplyTo: "bulletin-next#1",
			extra: true,
		} satisfies WorkflowInputData;
		return {
			output: [{ type: "text", text: JSON.stringify({ ref, submitted }) }],
		};
	},
});
const extension = defineExtension({
	name: "bulletin",
	tasks: [Fault],
	tools: [seedRecords],
});
const Config = defineDoc({
	kind: "bulletin.config",
	version: 1,
	scope: "session",
	checkpointWhen: () => false,
	initial: () => ({
		label: "valid",
		key: "",
		channels: [] as string[],
		display: { prefix: "" },
	}),
});

export const bulletin = {
	extension,
	entry: { model: { provider: "faux", modelId: "a" }, extensions: [extension] },
	options: {
		schema: obj({
			label: str(),
			key: str({ format: "secret", description: privateDoc }),
			channels: arr(str()),
			display: obj({ prefix: str() }),
		}),
		async get(tx) {
			const doc = await tx.doc(RecordDoc);
			doc.reads++;
			const { label, key, channels, display } = await tx.doc(Config);
			return {
				label,
				key,
				channels,
				display,
				...(label === "invalid" ? { undeclared: privateDoc } : {}),
			};
		},
		async set(tx, { label, key }) {
			Object.assign(await tx.doc(Config), { label, key });
		},
		check: (value) =>
			value.label === "invalid" ? [{ path: "/label", message: secret }] : [],
	},
	workflowView: {
		description: "Published bulletin issues",
		async page(reader, { limit, cursor }, c) {
			assert.deepEqual(Object.keys(reader).sort(), ["entry", "snapshot"]);
			assert.equal("commit" in reader || "conversation" in reader, false);
			const doc = await reader.snapshot(RecordDoc, c);
			if (!doc?.headline) return { items: [] };
			assert.ok(limit <= 50);
			const summary = doc.headline;
			Reflect.set(doc, "headline", privateDoc); // A reader must not hand out store-owned mutable state.
			if (cursor === "oversize")
				return {
					items: Array.from({ length: limit + 1 }, () => ({
						key: "issue:1",
						summary: privateDoc,
					})),
				};
			return cursor === undefined
				? {
						items: [{ key: "issue:1", summary, startKey: "issue:1" }],
						next: "issue:2-bookmark",
					}
				: { items: [{ key: "issue:2", summary: "Second issue" }] };
		},
		async detail(reader, key, c) {
			if (key === "broken") throw new Error(rawError);
			if (key === "long")
				return {
					text: `${"🌊".repeat(9000)}\nLast line`,
					startKey: "issue:long",
				};
			if (key !== "1" && key !== "issue:1") return undefined;
			const doc = await reader.snapshot(RecordDoc, c);
			assert.ok(doc);
			const filing = await reader.entry(Bulletin, doc.entry, c);
			assert.equal((await reader.entry(doc.entry, c))?.id, doc.entry);
			assert.equal(
				await reader.entry(defineEntry("bulletin.other"), doc.entry, c),
				undefined,
			);
			return {
				text: `${doc.headline} (reads: ${doc.reads}, filing recovered: ${filing?.data.text === privateDoc})`,
				startKey: "issue:1",
			};
		},
	},
	async startFromReference() {
		throw new Error("Observation must not run the initializer");
	},
} satisfies ExtensionModule;
