import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { calls, type Host } from "../../src/host/calls.js";

test("history starts one read per turn without waiting for earlier reads", async () => {
	let release = () => {};
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	const failure = new Error("history read failed");
	const starts: number[] = [];
	// Stub the host at the conversation read boundary, without storage's own queue.
	const host = {
		projects: {
			list: () => [],
			get: () => ({
				store: {
					harness: {
						conversation: async (id: number) => ({
							entries: async () => {
								starts.push(id);
								if (id === 1) await held;
								if (id === 2) throw failure;
								return { items: [] };
							},
						}),
					},
				},
			}),
		},
	} as unknown as Host;
	const { history: historyCall, projects: projectsCall } = calls;
	assert.ok(historyCall && projectsCall);
	const history = (conversation: number, cursor?: string) =>
		historyCall.dispatch(host, "device", {
			project: "p",
			conversation,
			cursor,
		});

	// This checkpoint is queued before any history start can schedule a turn.
	const beforeReads = setImmediate();
	const reads = Promise.allSettled([history(1), history(2), history(3)]);
	try {
		const bypass = await Promise.race([
			beforeReads,
			Promise.all([projectsCall.dispatch(host, "device", {}), history(1, "!")]),
		]);
		assert.ok(
			bypass,
			"projects and bad cursors must not wait for a history turn",
		);
		const [projects, invalid] = bypass;
		assert.deepEqual(projects, { result: { items: [] } });
		assert.ok("refused" in invalid);
		assert.equal(invalid.refused.code, "bad_cursor");
		assert.deepEqual(starts, []);

		for (const expected of [[1], [1, 2], [1, 2, 3]]) {
			await setImmediate();
			assert.deepEqual(starts, expected);
		}
	} finally {
		release();
	}
	assert.deepEqual(await reads, [
		{ status: "fulfilled", value: { result: { items: [] } } },
		{ status: "rejected", reason: failure },
		{ status: "fulfilled", value: { result: { items: [] } } },
	]);
});
