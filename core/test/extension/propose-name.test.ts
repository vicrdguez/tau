import assert from "node:assert/strict";
import { test } from "node:test";
import {
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	type UserMessage,
} from "@earendil-works/pi-ai";
import { conversationName, proposeConversationName } from "tau";
import { context, setup } from "../store/setup.js";

test("a proposal sends only the first user's leading excerpt and returns a fitted visible label", async (t) => {
	const {
		store: { harness: h },
		conversation: id,
		basis,
		commits,
	} = await setup();
	t.after(() => h.close(context));
	const c = (await h.conversation(id, context))!;
	const models = createModels();
	const faux = fauxProvider({ models: [{ id: "a" }, { id: "b" }] });
	models.setProvider(faux.provider);
	await c.configure({ model: { provider: "faux", modelId: "a" } }, context);
	const signal = new AbortController();
	const runtime = {
		entries: c.entries.bind(c),
		agent: c.agent.bind(c),
		models,
		signal: signal.signal,
		now: () => 1,
	};
	const append = (content: UserMessage["content"]) =>
		h.commit(
			(tx) =>
				tx.appendEntry(id, {
					kind: "pi.user",
					model: [{ role: "user", timestamp: 1, content }],
				}),
			context,
		);
	await basis("private bookkeeping");
	assert.equal(await proposeConversationName(runtime, context), undefined);
	assert.equal(faux.state.callCount, 0);
	const excerpt = "🚀".repeat(2000);
	await append([
		{ type: "text", text: excerpt + "overflow" },
		{ type: "text", text: "attachment" },
	]);
	await append("later");
	const selected: string[] = [];
	const reply = fauxAssistantMessage([
		{ type: "thinking", thinking: "private" },
		{ type: "text", text: ' "Fix\nexports" ' },
	]);
	faux.setResponses(
		[0, 1].map(() => (request, _opts, _state, model) => {
			selected.push(model.id);
			const users = request.messages.filter((m) => m.role === "user");
			assert.equal(users.length, 1);
			assert.equal(users[0]?.content, excerpt);
			return reply;
		}),
	);
	const before = commits();
	assert.equal(
		await proposeConversationName(runtime, context),
		'"Fix exports"',
	);
	assert.equal(
		await proposeConversationName(runtime, context, {
			model: { provider: "faux", modelId: "b" },
		}),
		'"Fix exports"',
	);
	assert.deepEqual(selected, ["a", "b"]);
	assert.equal(commits(), before);
	assert.equal(await conversationName(h, id, context), undefined);
	assert.equal(
		await proposeConversationName(runtime, context, {
			model: { provider: "faux", modelId: "absent" },
		}),
		undefined,
	);
	for (const response of [
		fauxAssistantMessage("partial", { stopReason: "length" }),
		fauxAssistantMessage([fauxToolCall("write", {})]),
		fauxAssistantMessage("error", { stopReason: "error" }),
		fauxAssistantMessage(" \n "),
	]) {
		faux.setResponses([response]);
		assert.equal(await proposeConversationName(runtime, context), undefined);
	}
	const infer = t.mock.method(
		models,
		"completeSimple",
		async (...args: Parameters<typeof models.completeSimple>) => {
			void args;
			throw new Error("provider timeout");
		},
	);
	assert.equal(await proposeConversationName(runtime, context), undefined);
	assert.equal(infer.mock.callCount(), 1);
	const opts = infer.mock.calls[0]!.arguments[2]!;
	assert.equal(opts.signal, runtime.signal);
	assert.equal(opts.maxRetries, 0);
	assert.ok(opts.timeoutMs && opts.timeoutMs > 0);
	signal.abort();
	assert.equal(await proposeConversationName(runtime, context), undefined);
	await assert.rejects(
		proposeConversationName(
			{
				...runtime,
				entries: async () => {
					throw Error("storage unavailable");
				},
			},
			context,
		),
		/storage unavailable/,
	);
});

test("a blank opening prompt never falls back to attachment text or a later prompt", async (t) => {
	const {
		store: { harness: h },
		conversation: id,
	} = await setup();
	t.after(() => h.close(context));
	const c = (await h.conversation(id, context))!;
	await h.commit(async (tx) => {
		for (const content of [
			[
				{ type: "text" as const, text: " " },
				{ type: "text" as const, text: "attachment" },
			],
			"later",
		])
			await tx.appendEntry(id, {
				kind: "pi.user",
				model: [{ role: "user", timestamp: 1, content }],
			});
	}, context);
	const models = createModels();
	const infer = t.mock.method(models, "completeSimple");
	const resolve = t.mock.fn(c.agent.bind(c));
	assert.equal(
		await proposeConversationName(
			{
				entries: c.entries.bind(c),
				models,
				signal: new AbortController().signal,
				now: () => 1,
				agent: resolve,
			},
			context,
		),
		undefined,
	);
	assert.equal(infer.mock.callCount(), 0);
	assert.equal(resolve.mock.callCount(), 0);
});

test("a proposal reads only the opening page, so a prompt after it is never sent", async (t) => {
	const {
		store: { harness: h },
		conversation: id,
		basis,
	} = await setup();
	t.after(() => h.close(context));
	const c = (await h.conversation(id, context))!;
	for (let i = 0; i < 20; i++) await basis(`bookkeeping ${i}`);
	await h.commit(
		(tx) =>
			tx.appendEntry(id, {
				kind: "pi.user",
				model: [{ role: "user", timestamp: 1, content: "late prompt" }],
			}),
		context,
	);
	const models = createModels();
	const infer = t.mock.method(models, "completeSimple");
	const entries = t.mock.fn(c.entries.bind(c));
	assert.equal(
		await proposeConversationName(
			{
				entries,
				models,
				signal: new AbortController().signal,
				now: () => 1,
				agent: c.agent.bind(c),
			},
			context,
		),
		undefined,
	);
	assert.equal(infer.mock.callCount(), 0);
	assert.equal(entries.mock.callCount(), 1);
});
