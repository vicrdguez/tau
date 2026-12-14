import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { start, type Watch } from "./helpers.js";

async function firstFrame(watch: Watch) {
	await watch.until((w) => w.value !== undefined || w.closed);
	assert.equal(watch.status, 200, JSON.stringify(watch.refused));
	assert.equal(watch.frames, 1);
	return Buffer.byteLength(
		`data: ${JSON.stringify({ ops: watch.lastOps })}\n\n`,
	);
}

test("open refuses invalid initial limits, including with after; timeline does not accept a limit", async () => {
	const s = await start();
	try {
		await s.call("bind", { project: "p", workdir: "/tmp", extensions: [] });
		const { conversation } = (
			await s.call("create", { project: "p", model: "faux/a" })
		).body.result;
		const refuse = async (call: string, body: object) => {
			const watch = s.watch(call, body);
			try {
				await watch.until((w) => w.closed || w.value !== undefined);
				assert.equal(watch.status, 400, JSON.stringify(body));
				assert.equal(watch.refused?.refused?.code, "bad_request");
			} finally {
				watch.close();
			}
		};
		for (const initialEntryLimit of [-1, 101, 1.5, 2 ** 53, "6", null]) {
			await refuse("open", { project: "p", conversation, initialEntryLimit });
		}
		await refuse("open", {
			project: "p",
			conversation,
			after: 0,
			initialEntryLimit: 0,
		});
		await refuse("timeline", { project: "p", initialEntryLimit: 0 });
	} finally {
		await s.close();
	}
});

test("open offers lightweight first frames and the default keeps 100, dropping to 50 only past 100", async () => {
	let enter!: () => void;
	const entered = new Promise<void>((resolve) => {
		enter = resolve;
	});
	let release!: () => void;
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	let append!: (count: number) => Promise<void>;
	let index = 0;
	const extension = defineExtension({
		name: "window",
		tools: [
			defineTool({
				name: "fill",
				description: "Append entries while held.",
				parameters: obj({}),
				execute: async (_args, api, c) => {
					append = async (count) => {
						for (let i = 0; i < count; i++)
							await api.commit(async (tx) => {
								const note = index++;
								await tx.appendEntry(api.conversationId, {
									kind: "window.note",
									data:
										note === 53
											? { index: note, result: "x".repeat(512 * 1024) }
											: { index: note },
								});
							}, c);
					};
					enter();
					await held;
					return { output: [{ type: "text", text: "done" }] };
				},
			}),
		],
	});
	const s = await start({
		source: () => ({ modules: { window: { extension } }, failures: [] }),
	});
	try {
		await s.call("bind", {
			project: "p",
			workdir: "/tmp",
			extensions: ["window"],
		});
		const conversation = (
			await s.call("create", { project: "p", model: "faux/a" })
		).body.result.conversation;
		s.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("fill", {})], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Done."),
		]);
		await s.call("input", {
			project: "p",
			conversation,
			text: "fill",
			requestId: "fill",
		});
		await entered;
		await append(60);
		const target = { project: "p", conversation };
		assert.equal(
			(await s.call("rename", { ...target, name: "Window" })).status,
			200,
		);
		const live = s.watch("open", target);
		const defaultBytes = await firstFrame(live);
		assert.ok(defaultBytes > 512 * 1024);
		const latest = live.value.entries.at(-1).id;
		const zero = s.watch("open", { ...target, initialEntryLimit: 0 });
		assert.ok((await firstFrame(zero)) < defaultBytes / 100);
		assert.equal(zero.value.name, "Window");
		assert.ok(zero.value.docs["pi.agent"]);
		assert.deepEqual(zero.value, {
			...live.value,
			entries: [],
			before: latest,
		});

		const recent = s.watch("open", { ...target, initialEntryLimit: 6 });
		assert.ok((await firstFrame(recent)) < defaultBytes / 100);
		const boundary = live.value.entries.at(-7).id;
		assert.deepEqual(recent.value, {
			...live.value,
			entries: live.value.entries.slice(-6),
			before: boundary,
		});
		const previous = await s.call("history", {
			...target,
			maxEntryId: recent.value.before,
			limit: 1,
		});
		assert.equal(previous.status, 200);
		assert.deepEqual(previous.body.result.items, [live.value.entries.at(-7)]);
		recent.close();
		assert.equal(
			live.value.entries.length,
			50,
			"the first window is exactly 50",
		);
		assert.equal(live.value.entries[0].data.index, 10);
		const before = live.value.before;
		assert.equal(typeof before, "number");
		await append(50);
		await live.until((w) => w.value.entries.at(-1).data.index === 109);
		await zero.until((w) => w.value.entries.at(-1)?.data.index === 109);
		assert.deepEqual(zero.value.entries, live.value.entries.slice(-50));
		assert.equal(zero.value.before, latest);
		zero.close();
		assert.equal(
			live.value.entries.length,
			100,
			"100 entries do not cause a drop",
		);
		assert.equal(live.value.before, before);
		const full = s.watch("open", { ...target, initialEntryLimit: 100 });
		await firstFrame(full);
		assert.deepEqual(full.value, live.value);
		const dropped = live.value.entries[50].id;
		await append(1);
		await live.until((w) => w.value.entries.at(-1).data.index === 110);
		await full.until((w) => w.value.entries.at(-1).data.index === 110);
		assert.deepEqual(
			full.value,
			live.value,
			"initial limits do not change trimming",
		);
		full.close();
		assert.equal(
			live.value.entries.length,
			50,
			"the 101st entry drops the oldest 51",
		);
		assert.equal(live.value.before, dropped);
		assert.equal(live.value.entries[0].data.index, 61);
		live.close();
	} finally {
		release();
		await s.close();
	}
});
