import assert from "node:assert/strict";
import { test } from "node:test";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { start } from "./helpers.js";

const storageWithFault =
	(failedRead: () => string | undefined) => async (file: string) => {
		const backing = await openNodeSqliteStorage(file);
		return new Proxy(backing, {
			get(target, property) {
				if (property === failedRead())
					return async () => {
						throw new Error("disk read failed");
					};
				const value = Reflect.get(target, property);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
	};

test("a real Storage rejection over HTTP has only unknown storage_failed with status 500", async () => {
	let fail = false;
	const s = await start({
		storage: storageWithFault(() => (fail ? "scanConversations" : undefined)),
	});
	try {
		await s.call("bind", { project: "p", workdir: "/tmp", extensions: [] });
		assert.equal((await s.call("conversations", { project: "p" })).status, 200);
		fail = true;
		const reply = await s.call("conversations", { project: "p" });
		assert.equal(reply.status, 500);
		assert.equal(reply.headers["tau-protocol"], "1");
		assert.deepEqual(Object.keys(reply.body), ["unknown"]);
		assert.equal(reply.body.unknown?.code, "storage_failed");
		assert.equal(typeof reply.body.unknown?.message, "string");
	} finally {
		await s.close();
	}
});

test("a failed lightweight snapshot replies with JSON and ends existing streams as failed", async () => {
	let fail = false;
	const s = await start({
		storage: storageWithFault(() => (fail ? "scanEntryIds" : undefined)),
	});
	try {
		assert.equal(
			(await s.call("bind", { project: "p", workdir: "/tmp", extensions: [] }))
				.status,
			200,
		);
		const created = await s.call("create", { project: "p", model: "faux/a" });
		assert.equal(created.status, 200);
		const body = {
			project: "p",
			conversation: created.body.result.conversation,
			initialEntryLimit: 0,
		};
		const live = s.watch("open", body);
		await live.until(
			(w) => w.value !== undefined || w.closed,
			"the first watch to open",
		);
		assert.equal(live.status, 200);

		fail = true;
		const rejected = s.watch("open", body);
		await rejected.until(
			(w) => w.closed || w.value !== undefined,
			"the rejected snapshot",
		);
		assert.equal(rejected.status, 500);
		assert.equal(rejected.headers["content-type"], "application/json");
		assert.deepEqual(Object.keys(rejected.refused ?? {}), ["unknown"]);
		assert.equal(rejected.refused?.unknown?.code, "storage_failed");
		await live.until((w) => w.closed, "the existing stream to end");
		assert.equal(live.end, "failed");
	} finally {
		await s.close();
	}
});
