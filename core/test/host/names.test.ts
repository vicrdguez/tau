import assert from "node:assert/strict";
import { test } from "node:test";
import { start } from "./helpers.js";

test("another device renames an open conversation; list, deltas and a fresh open agree", async (t) => {
	let s = await start();
	t.after(() => s.close());
	await s.call("bind", { project: "p", workdir: "/tmp", extensions: [] });
	const { conversation } = (
		await s.call("create", { project: "p", model: "faux/a" })
	).body.result;
	const target = { project: "p", conversation };
	const rows = async () =>
		(await s.call("conversations", { project: "p" })).body.result.items;
	const summary = {
		conversation,
		state: "idle",
		model: "faux/a",
		contextUsage: { windowTokens: 128_000 },
	};
	assert.deepEqual(await rows(), [summary]);
	const live = s.watch("open", target);
	await live.until((w) => w.value !== undefined);
	assert.equal("name" in live.value, false);
	const phone = await s.pair("phone");
	const name = "🚀".repeat(80);
	for (const text of ["First name", name]) {
		assert.deepEqual(
			(await s.call("rename", { ...target, name: " " + text + " " }, phone))
				.body,
			{ result: {} },
		);
		await live.until((w) => w.value.name === text);
		assert.deepEqual(live.lastOps, [["s", ["name"], text]]);
	}
	for (const invalid of [
		"",
		"   ",
		"a".repeat(81),
		"\na",
		"a\r",
		"a\tb",
		"a\0b",
		"a\u0080b",
		"a\u2028b",
		"\u2029a",
		"\ud800",
		"\udfff",
		null,
	]) {
		const reply = await s.call("rename", { ...target, name: invalid });
		assert.equal(
			reply.body.refused?.code,
			"bad_request",
			JSON.stringify(invalid),
		);
		assert.ok(
			reply.body.refused?.errors.some(
				(e: { path: string }) => e.path === "/name",
			),
		);
	}
	for (const [patch, code] of [
		[{ project: "missing" }, "unknown_project"],
		[{ conversation: 999 }, "unknown_conversation"],
	] as const) {
		assert.equal(
			(await s.call("rename", { ...target, ...patch, name: "No" })).body.refused
				?.code,
			code,
		);
	}
	const applied = live.value;
	live.close();
	s = await s.restart();
	assert.deepEqual(await rows(), [{ ...summary, name }]);
	const fresh = s.watch("open", { ...target, after: 999 });
	await fresh.until((w) => w.value !== undefined);
	assert.deepEqual(fresh.value, applied);
	fresh.close();
});
