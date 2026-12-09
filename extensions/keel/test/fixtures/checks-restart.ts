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
import { git } from "./repo.ts";

const [root, file, rawId, phase, counter] = process.argv.slice(2);
assert.ok(root && file && rawId && phase && counter);
const id = Number(rawId) as ConversationId;
const sqlite = await openNodeSqliteStorage(file);
const storage = new Proxy(sqlite, {
	get(target, key) {
		const value = Reflect.get(target, key, target);
		if (key !== "commit")
			return typeof value === "function" ? value.bind(target) : value;
		return async (...args: Parameters<Storage["commit"]>) => {
			if (phase === "publish" && git(root, "branch", "--list", "trunk")) {
				writeSync(1, "published\n");
				process.kill(process.pid, "SIGKILL");
			}
			return target.commit(...args);
		};
	},
});
const { store, providers } = await buildStore(storage);
const h = store.harness;
const idle = fauxAssistantMessage("Waiting.");
providers.coordinator!.setResponses([idle]);
providers.designer!.setResponses(
	phase === "publish"
		? [
				fauxAssistantMessage(
					[
						fauxToolCall("checks", {
							file: JSON.stringify([
								{
									id: "proof",
									argv: ["sh", "-ec", 'echo proof >> "$1"', "proof", counter],
									timeoutMs: 5000,
								},
							]),
						}),
					],
					{ stopReason: "toolUse" },
				),
				idle,
				idle,
			]
		: [idle],
);
if (phase === "publish")
	await (await h.conversation(id, ctx))!.submit(
		{ type: "input", content: "Add checks." },
		ctx,
	);
h.resume();
for (;;) {
	const tasks = (await h.inspect(ctx)).tasks;
	if (!tasks.length) break;
	for (const { record } of tasks) {
		const end = await h.waitForTask(record.id, ctx);
		assert.notEqual(
			end.state.outcome.status,
			"faulted",
			JSON.stringify(end.state.outcome),
		);
	}
}
assert.equal(phase, "resume");
const w = await h.snapshot(WorkDoc, id, ctx);
assert.ok(w?.delivery.at === "build", JSON.stringify(w));
assert.equal(w.delivery.build.trunk, git(root, "rev-parse", "trunk"));
await h.close(ctx);
