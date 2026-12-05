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

const [file, id, phase] = process.argv.slice(2);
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
assert.ok(d.at === "build");
providers.verifier!.setResponses([
	fauxAssistantMessage(
		[fauxToolCall("verdict", { outcome: "pass", text: "Reviewed." })],
		{ stopReason: "toolUse" },
	),
]);
const idle = fauxAssistantMessage("Waiting.");
providers.coordinator!.setResponses(
	phase === "plan"
		? [
				fauxAssistantMessage([fauxToolCall("merge", { worker: "w1" })], {
					stopReason: "toolUse",
				}),
				idle,
				idle,
			]
		: [idle, idle],
);
if (phase === "plan")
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
assert.equal(phase, "complete");
const w = await work();
assert.equal(w.agents.length, 3);
assert.ok(w.delivery.at === "build" && w.delivery.build.workers.w1?.merged);
await h.close(ctx);
