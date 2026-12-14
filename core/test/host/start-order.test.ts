import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { startServer } from "../../src/host/index.js";
import { modules, WEEK } from "./extensions.js";
import { faux, start, until } from "./helpers.js";

test("invalid devices or a failed later project open refuse startup before any due task runs", async () => {
	let clock = Date.UTC(2026, 10, 14);
	const s = await start({
		source: () => ({ modules, failures: [] }),
		now: () => clock,
	});
	try {
		await s.call("bind", {
			project: "p",
			workdir: "/tmp",
			extensions: ["flow"],
		});
		await s.call("setOptions", {
			project: "p",
			extension: "flow",
			patch: { designer: "faux/a" },
		});
		const conversation = (
			await s.call("create", { project: "p", workflow: "flow" })
		).body.result.conversation;
		s.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("schedule", {})], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Scheduled."),
		]);
		await s.call("input", {
			project: "p",
			conversation,
			text: "Schedule.",
			requestId: "schedule",
		});
		await until("the timer sleeps", async () =>
			JSON.stringify(
				(await s.call("history", { project: "p", conversation })).body,
			).includes("Scheduled."),
		);
		assert.equal(
			(
				await s.call("bind", {
					project: "z",
					workdir: "/tmp",
					extensions: [],
				})
			).status,
			200,
		);
		await s.close();
		clock += WEEK + 1;
		const file = path.join(s.home, "devices.json");
		const good = await readFile(file, "utf8");
		await writeFile(file, "{broken");
		await assert.rejects(
			startServer({
				home: s.home,
				source: () => ({ modules, failures: [] }),
				models: faux().models,
				port: 0,
				now: () => clock,
			}),
		);
		await writeFile(file, good);
		await assert.rejects(
			startServer({
				home: s.home,
				source: () => ({ modules, failures: [] }),
				models: faux().models,
				port: 0,
				now: () => clock,
				storage: async (file) => {
					if (path.dirname(file) === path.join(s.home, "projects", "z")) {
						// Give an incorrectly resumed due task in p time to write its entry.
						await setTimeout(150);
						throw new Error("later project failed to open");
					}
					return openNodeSqliteStorage(file);
				},
			}),
			/later project failed to open/,
		);
		const missing = await s.restart({
			source: () => ({ modules: {}, failures: [] }),
			now: () => clock,
		});
		try {
			const history = await missing.call("history", {
				project: "p",
				conversation,
			});
			assert.ok(
				!history.body.result.items.some(
					(entry: { kind: string }) => entry.kind === "flow.woke",
				),
				"nothing runs during a refused start",
			);
		} finally {
			await missing.close();
		}
		const ready = await s.restart({ now: () => clock });
		try {
			await until("the installed extension wakes the timer", async () =>
				(
					await ready.call("history", { project: "p", conversation })
				).body.result.items.some(
					(entry: { kind: string }) => entry.kind === "flow.woke",
				),
			);
		} finally {
			await ready.close();
		}
	} finally {
		await s.close();
	}
});
