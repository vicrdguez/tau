import assert from "node:assert/strict";
import { test } from "node:test";
import { conversationName } from "tau";
import { context, failing, say, world } from "./setup.ts";

test("a later designer run retries the opening prompt, but named designers and forks do not ask", async (t) => {
	const w = await world();
	t.after(() => w.close());
	await w.setOptions({
		designer: "faux/faux-a",
		implementer: "faux/faux-b",
		reviewer: "faux/faux-b",
	});
	const id = await w.create();
	w.script("designer", say("One"), say("Two"), say("Three"), say("Fork"));
	w.script("other", failing(), say("Repair duplicate exports"));
	await w.submit(id, "Exports repeat");
	await w.settle();
	assert.equal(await conversationName(w.harness, id, context), undefined);
	await w.submit(id, "Second request");
	await w.settle();
	assert.equal(
		await conversationName(w.harness, id, context),
		"Repair duplicate exports",
	);
	await w.submit(id, "Third request");
	await w.settle();
	const first = (await w.entries(id, "pi.user"))[0]!;
	const child = await w.harness.commit(
		(tx) =>
			tx.forkConversation(id, first.id, { ownership: { kind: "ownerless" } }),
		context,
	);
	await w.submit(child.id, "Fork request");
	await w.settle();
	assert.equal(await conversationName(w.harness, child.id, context), undefined);
	const proposals = w.requests.filter((r) => r.role === "other");
	assert.equal(proposals.length, 2);
	assert.ok(
		proposals.every(
			(r) =>
				r.seen.includes("Exports repeat") && !r.seen.includes("Second request"),
		),
	);
});
