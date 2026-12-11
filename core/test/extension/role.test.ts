import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
	fauxAssistantMessage,
	fauxProvider,
} from "@earendil-works/pi-ai/providers/faux";
import {
	AgentDoc,
	createRegistry,
	defineExtension,
	defineTask,
	defineTool,
	Harness,
	MemoryStorage,
	ReadAfterWrite,
} from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { obj } from "@earendil-works/pi-schema";
import { type RoleSettings, role } from "tau";
import { builtInExtensions } from "../../src/host/catalogue.js";
import { context, fixture } from "./fixture.js";

const settings = {
	model: { provider: "local", modelId: "chosen" },
	extensions: [],
	instructions: "Review only.",
	cwd: "/work",
} satisfies RoleSettings;

test("role creates an ownerless conversation with settings and no first input", async (t) => {
	const h = await fixture(t);
	const id = await h.commit(
		(tx) => role(tx, settings, { kind: "ownerless" }),
		context,
	);
	const conversation = await h.conversation(id, context);
	assert.ok(conversation);
	assert.deepEqual(await h.snapshot(AgentDoc, id, context), {
		...settings,
		extensions: ["system-prompt", "codemode", "agents-md"],
	});
	const record = await h.commit((tx) => tx.conversation(id), context);
	assert.equal(record?.owner, undefined);
	assert.deepEqual(
		(await conversation.entries({}, 10, undefined, context)).items,
		[],
	);
});

test("role rolls back conversation creation when configuration or the caller fails", async (t) => {
	const h = await fixture(t);
	await assert.rejects(
		h.commit(
			(tx) => role(tx, { ...settings, maxTurns: 0 }, { kind: "ownerless" }),
			context,
		),
		RangeError,
	);
	await assert.rejects(
		h.commit(async (tx) => {
			await role(tx, settings, { kind: "ownerless" });
			throw new Error("caller failed");
		}, context),
		/caller failed/,
	);
	assert.deepEqual(
		(await h.commit((tx) => tx.scanConversations({}, 10), context)).items,
		[],
	);
});

test("role preserves task ownership and inherited fields it does not name", async (t) => {
	const h = await fixture(t);
	const parent = await h.createConversation(
		{
			ownership: { kind: "ownerless" },
			agent: { instructions: "Inherited.", cwd: "/parent", maxTurns: 4 },
		},
		context,
	);
	const task = defineTask<null, { phase: "done" }, null>({
		name: "kit.owner",
		version: 1,
		initial: () => ({ phase: "done" }),
		phases: {
			done: async (_task, runtime, ctx) => {
				await runtime.commit(
					() => ({
						status: "terminal",
						outcome: { status: "completed", result: null },
					}),
					ctx,
				);
			},
		},
		abort: async (_task, runtime, ctx) => {
			await runtime.commit(
				() => ({ status: "terminal", outcome: { status: "aborted" } }),
				ctx,
			);
		},
	});
	const taskId = await parent.commit(
		(tx) => tx.createTask(task, null, { ownership: { kind: "conversation" } }),
		context,
	);
	const id = await h.commit(
		(tx) =>
			role(
				tx,
				{ model: settings.model, extensions: [], cwd: "/child" },
				{ kind: "task", taskId },
			),
		context,
	);
	assert.deepEqual(
		(await h.commit((tx) => tx.conversation(id), context))?.owner,
		{ conversationId: parent.id, taskId },
	);
	assert.deepEqual(await h.snapshot(AgentDoc, id, context), {
		model: settings.model,
		extensions: ["system-prompt", "codemode", "agents-md"],
		cwd: "/child",
		instructions: "Inherited.",
		maxTurns: 4,
	});
});

test("input after role in the same commit is refused", async (t) => {
	const h = await fixture(t);
	const existing = await h.createConversation(
		{ ownership: { kind: "ownerless" } },
		context,
	);
	await assert.rejects(
		h.commit(async (tx) => {
			await role(tx, settings, { kind: "ownerless" });
			await existing.admit(tx, {
				type: "input",
				content: "Not in this commit.",
			});
		}, context),
		ReadAfterWrite,
	);
	assert.equal(
		(await h.commit((tx) => tx.scanConversations({}, 10), context)).items
			.length,
		1,
	);
});

test("role model and tool selection reach requests; only open roles gain later defaults", async (t) => {
	const tool = (name: string) =>
		defineTool({
			name,
			description: name,
			parameters: obj({}),
			execute: async () => ({
				output: [{ type: "text" as const, text: "ok" }],
			}),
		});
	const read = tool("read");
	const write = tool("write");
	const publish = tool("publish");
	const review = tool("review");
	const search = tool("search");
	const coding = defineExtension({ name: "coding", tools: [read, write] });
	const workflow = defineExtension({
		name: "workflow",
		tools: [publish, review],
	});
	const web = defineExtension({ name: "web", tools: [search] });
	const registry = createRegistry();
	for (const extension of builtInExtensions) registry.install(extension);
	registry.install(coding);
	registry.install(workflow);
	const defaults = [coding];
	const faux = fauxProvider({ provider: "kit", models: [{ id: "chosen" }] });
	const models = createModels();
	models.setProvider(faux.provider);
	const cwd = await mkdtemp(join(tmpdir(), "tau-role-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	await writeFile(join(cwd, "AGENTS.md"), "Preserve the review notes.\n");
	const seen: { model: string; tools: string[] }[] = [];
	const prompts: string[] = [];
	faux.setResponses(
		Array.from({ length: 4 }, () => (request, _options, _state, model) => {
			const names = new Set<string>();
			for (const message of request.messages) {
				if (message.role !== "system") continue;
				for (const item of message.toolsRemoved ?? []) names.delete(item.name);
				for (const item of message.toolsAdded ?? []) names.add(item.name);
			}
			seen.push({ model: model.id, tools: [...names].sort() });
			prompts.push(getCurrentSystemPrompt(request.messages));
			return fauxAssistantMessage("Done.");
		}),
	);
	const h = await Harness.open(
		new MemoryStorage(),
		{ models, registry, settings: () => ({ extensions: defaults }) },
		context,
	);
	t.after(() => h.close(context));
	const open = await h.commit(
		(tx) =>
			role(
				tx,
				{
					model: { provider: "kit", modelId: "chosen" },
					extensions: { add: [workflow] },
					tools: { remove: [write, review] },
				},
				{ kind: "ownerless" },
			),
		context,
	);
	const codingRead = CodingTools.tools?.find((tool) => tool.name === "read");
	assert.ok(codingRead);
	const closed = await h.commit(
		(tx) =>
			role(
				tx,
				{
					model: { provider: "kit", modelId: "chosen" },
					extensions: [workflow, CodingTools],
					tools: [codingRead],
					cwd,
					instructions: "Review the change.",
				},
				{ kind: "ownerless" },
			),
		context,
	);
	for (const afterInstall of [false, true]) {
		if (afterInstall) {
			registry.install(web);
			defaults.push(web);
		}
		for (const id of [open, closed]) {
			const conversation = await h.conversation(id, context);
			assert.ok(conversation);
			const submission = await conversation.submit(
				{ type: "input", content: "Work." },
				context,
			);
			assert.equal((await submission.wait(context)).status, "done");
		}
	}
	assert.deepEqual(seen, [
		{ model: "chosen", tools: ["publish", "read"] },
		{ model: "chosen", tools: ["codemode", "read"] },
		{ model: "chosen", tools: ["publish", "read", "search"] },
		{ model: "chosen", tools: ["codemode", "read"] },
	]);
	for (const prompt of [prompts[1], prompts[3]]) {
		assert.ok(prompt);
		assert.match(prompt, /^You are a coding assistant running inside Tau,/);
		assert.match(
			prompt,
			/<tools>\n- read: Read file contents\n- codemode: Run JavaScript that calls other tools\nAdditional tools may be available\.\n<\/tools>/,
		);
		assert.match(
			prompt,
			/<rules>\n- Use read to examine files instead of cat or sed\.\n- Use codemode to batch independent tool calls \(Promise\.allSettled\), chain them, or filter large output, instead of many separate calls\.\n- Be concise in your responses\n- Show file paths clearly when working with files\n<\/rules>/,
		);
		assert.match(
			prompt,
			/<\/rules>[\s\S]*<codemode>[\s\S]*Preserve the review notes\.[\s\S]*<instructions>[\s\S]*Review the change\./,
		);
	}
});
