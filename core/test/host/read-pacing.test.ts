import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	withAbortSignal,
} from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import {
	createRegistry,
	defineExtension,
	defineTask,
	LiveDoc,
	MemoryStorage,
} from "@earendil-works/pi-durable";
import { readConversationPage } from "../../src/host/conversation-summary.js";
import { scanFaults } from "../../src/host/faults.js";
import type { OpenProject } from "../../src/host/projects.js";
import { eventLog } from "../../src/store/index.js";
import { openStore } from "../../src/store/testing.js";

const task = defineTask<boolean, { phase: "run" }, null>({
	name: "fixture.read-pacing",
	version: 1,
	initial: () => ({ phase: "run" }),
	phases: {
		run(record, runtime, c) {
			if (record.input) throw new Error("old fault");
			return runtime.commit(
				() => ({
					status: "terminal",
					outcome: { status: "completed", result: null },
				}),
				c,
			);
		},
	},
	abort: async () => {},
});

async function fixture(t: TestContext) {
	const models = createModels();
	const storage = new MemoryStorage();
	const registry = createRegistry();
	registry.install(defineExtension({ name: "fixture", tasks: [task] }));
	const store = await openStore(storage, { models, registry }, context);
	const { harness } = store;
	t.after(() => harness.close(context));
	const log = await harness.commit(eventLog, context);
	const open = { store, log } as OpenProject;
	const create = () =>
		harness.commit(
			(tx) => tx.createConversation({ ownership: { kind: "ownerless" } }),
			context,
		);
	return { models, storage, harness, open, create };
}

test("a conversation list observes cancellation between summary reads", async (t) => {
	const f = await fixture(t);
	await f.create();
	await f.create();
	const stop = new AbortController();
	const reason = new Error("stop listing");
	let now = 0;
	let summaries = 0;
	t.mock.method(performance, "now", () => now);
	const snapshot = f.harness.snapshot.bind(f.harness);
	t.mock.method(
		f.harness,
		"snapshot",
		(...args: Parameters<typeof snapshot>) => {
			if (Object.is(args[0], LiveDoc) && ++summaries === 1) {
				now = 2;
				setImmediate(() => stop.abort(reason));
			}
			return snapshot(...args);
		},
	);
	await assert.rejects(
		readConversationPage(
			f.open,
			f.models,
			50,
			undefined,
			withAbortSignal(stop.signal, context),
		),
		(error) => error === reason,
	);
	assert.equal(summaries, 1);
});

test("faults lets a commit run before continuing past a page of successful tasks", async (t) => {
	const f = await fixture(t);
	const { id: conversationId } = await f.create();
	const ids = await f.harness.commit(async (tx) => {
		const ids = [];
		for (let i = 0; i < 101; i++) {
			ids.push(
				await tx.createTask(task, i === 0, {
					conversationId,
					ownership: { kind: "conversation" },
					background: true,
				}),
			);
		}
		return ids;
	}, context);
	await Promise.all(ids.map((id) => f.harness.waitForTask(id, context)));
	let now = 0;
	let foreground = false;
	let written: Promise<unknown> | undefined;
	const observed: boolean[] = [];
	t.mock.method(performance, "now", () => now);
	const scan = f.storage.scanTasks.bind(f.storage);
	t.mock.method(f.storage, "scanTasks", (...args: Parameters<typeof scan>) => {
		if (
			args[0].kind === task.definition.name &&
			args[0].status === "terminal"
		) {
			observed.push(foreground);
			if (args[2] === undefined) {
				now = 2;
				written = new Promise<void>((resolve) => setImmediate(resolve)).then(
					() =>
						f.harness.commit(() => {
							foreground = true;
						}, context),
				);
			}
		}
		return scan(...args);
	});
	const result = await scanFaults(f.open, [task.definition.name], 50, {});
	await written;
	assert.deepEqual(observed, [false, true]);
	assert.deepEqual(
		result.items.map(({ task, error }) => [task, error]),
		[[ids[0], "old fault"]],
	);
	assert.deepEqual(result.positions, { [task.definition.name]: null });
});
