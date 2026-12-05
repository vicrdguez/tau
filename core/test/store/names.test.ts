import assert from "node:assert/strict";
import { test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { conversationName, eventLog, setConversationName } from "tau";
import { renameConversation } from "../../src/store/host.js";
import { context, setup } from "./setup.js";

test("names fill once, permit owner replacements and start empty on forks", async (t) => {
	const {
		store: { harness: h },
		conversation: id,
		basis,
	} = await setup();
	t.after(() => h.close(context));
	const fill = (text: string) =>
		h.commit((tx) => setConversationName(tx, id, text), context);
	const replace = (text: string) =>
		h.commit((tx) => renameConversation(tx, id, text), context);
	const read = () => conversationName(h, id, context);
	await fill("First");
	await fill("Second");
	assert.equal(await read(), "First");
	await replace("Owner");
	await fill("Late");
	assert.equal(await read(), "Owner");
	await replace("Changed");
	assert.equal(await read(), "Changed");
	const entry = await basis("checkpoint");
	const fork = await h.commit(
		(tx) =>
			tx.forkConversation(id, entry.id, { ownership: { kind: "ownerless" } }),
		context,
	);
	assert.equal(await conversationName(h, fork.id, context), undefined);
	await assert.rejects(
		h.commit(
			async (tx) => setConversationName(tx, await eventLog(tx), "Log"),
			context,
		),
		TypeError,
	);
	await assert.rejects(
		h.commit(
			(tx) => setConversationName(tx, 999 as ConversationId, "Missing"),
			context,
		),
	);
});

test("a name and a newly created role commit or roll back together", async (t) => {
	const {
		store: { harness: h },
	} = await setup();
	t.after(() => h.close(context));
	let created!: ConversationId;
	const create = (fail: boolean) =>
		h.commit(async (tx) => {
			created = (
				await tx.createConversation({ ownership: { kind: "ownerless" } })
			).id;
			await setConversationName(tx, created, "Role");
			if (fail) throw Error("cancel");
		}, context);
	await assert.rejects(create(true), /cancel/);
	assert.equal(await h.conversation(created, context), undefined);
	assert.equal(await conversationName(h, created, context), undefined);
	await create(false);
	assert.equal(await conversationName(h, created, context), "Role");
});

test("extension names fit one line of up to 80 Unicode scalars, idempotently", async (t) => {
	const {
		store: { harness: h },
	} = await setup();
	t.after(() => h.close(context));
	for (const [input, expected] of [
		["  \0\t\u2029", undefined],
		["  a\u0085\n\u2028\u00a0 b\ud800c\udfff ", "a b\ufffdc\ufffd"],
		["🚀".repeat(80), "🚀".repeat(80)],
		["🚀".repeat(81), "🚀".repeat(79) + "…"],
	] as const) {
		for (const raw of [input, ...(expected ? [expected] : [])]) {
			const id = await h.commit(async (tx) => {
				const { id } = await tx.createConversation({
					ownership: { kind: "ownerless" },
				});
				await setConversationName(tx, id, raw);
				return id;
			}, context);
			assert.equal(await conversationName(h, id, context), expected);
		}
	}
});
