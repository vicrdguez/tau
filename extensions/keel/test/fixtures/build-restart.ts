import assert from "node:assert/strict";
import { writeSync } from "node:fs";
import { BACKGROUND_CONTEXT as ctx } from "tau/chord";
import {
	type ConversationId,
	openNodeSqliteStorage,
	type Storage,
} from "tau/durable";
import { fauxAssistantMessage, fauxToolCall } from "tau/testing";
import { WorkDoc } from "../../src/work.ts";
import { buildStore } from "./build-store.ts";

const [file, id, phase, mode] = process.argv.slice(2);
assert.ok(file && id && phase);
const sqlite = await openNodeSqliteStorage(file);
function kill() {
	writeSync(1, phase + "\n");
	process.kill(process.pid, "SIGKILL");
}
const storage = new Proxy(sqlite, {
	get(target, k) {
		if (k !== "commit") {
			const v = Reflect.get(target, k, target);
			return typeof v === "function" ? v.bind(target) : v;
		}
		return async (...args: Parameters<Storage["commit"]>) => {
			for (const w of args[0].flat()) {
				if (w.type !== "task" || w.value.kind !== "keel.build") continue;
				if (phase === "publish" && w.value.memos?.published) kill();
				if (phase === "advance" && w.value.memos?.["merge-result"]) kill();
				if (
					phase === "cleanup" &&
					(w.value.state.status === "terminal" ||
						w.value.state.status === "completing")
				)
					kill();
			}
			const result = await target.commit(...args);
			for (const w of args[0].slice(0, result.stored).flat()) {
				if (phase === "review" && w.type === "conversation") kill();
				if (w.type !== "task" || w.value.kind !== "keel.build") continue;
				if (
					(mode === "land" &&
						["pin", "take", "prepare", "claim"].includes(phase) &&
						w.value.memos?.[phase]) ||
					(phase === "reviewed" &&
						w.value.memos?.prepare &&
						w.value.memos?.verdict) ||
					(phase === "plan" && w.value.memos?.plan) ||
					(phase === "verdict" && w.value.memos?.verdict)
				)
					kill();
			}
			return result;
		};
	},
});
const { store, providers } = await buildStore(storage),
	h = store.harness;
const work = async () =>
	(await h.snapshot(WorkDoc, Number(id) as ConversationId, ctx))!;
const d = (await work()).delivery;
assert.ok(d.at === "build" || (mode === "land" && d.at === "land"));
const pass = fauxAssistantMessage(
	[fauxToolCall("verdict", { outcome: "pass", text: "Reviewed." })],
	{ stopReason: "toolUse" },
);
providers.verifier!.setResponses([pass, pass]);
const idle = fauxAssistantMessage("Waiting.");
providers.coordinator!.setResponses(
	phase === "plan" || phase === "pin"
		? [
				fauxAssistantMessage(
					[
						mode === "land"
							? fauxToolCall("finish", {
									report: "The build is ready as designed.",
								})
							: fauxToolCall("merge", { worker: "w1" }),
					],
					{
						stopReason: "toolUse",
					},
				),
				idle,
				idle,
			]
		: [idle, idle],
);
if (phase === "plan" || phase === "pin")
	await (await h.conversation(d.build.coordinator, ctx))!.submit(
		{ type: "input", content: "Merge the book." },
		ctx,
	);
h.resume();
for (;;) {
	const tasks = (await h.inspect(ctx)).tasks.filter(
		(t) => t.record.kind !== "keel.owner-watch",
	);
	if (!tasks.length) break;
	for (const t of tasks) {
		const {
			state: { outcome },
		} = await h.waitForTask(t.record.id, ctx);
		assert.notEqual(outcome.status, "faulted", JSON.stringify(outcome));
	}
}
const w = await work();
if (mode === "land") {
	assert.equal(phase, "handover");
	assert.equal(w.delivery.at, "handover", JSON.stringify(w));
	assert.ok(w.asked.handover);
	assert.equal(w.agents.length, 5);
} else {
	assert.equal(phase, "complete");
	assert.equal(w.agents.length, 3);
	assert.ok(w.delivery.at === "build" && w.delivery.build.workers.w1?.merged);
}
await h.close(ctx);
