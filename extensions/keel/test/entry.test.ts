import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "tau/chord";
import {
	Codemode,
	CodingTools,
	createRegistry,
	MemoryStorage,
	NodeExecutionEnv,
} from "tau/durable";
import {
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	openStore,
} from "tau/testing";
import { entry, extension, options } from "../src/index.ts";

test("the public workflow entry starts a v2 designer with its own model and coding tools", async (t) => {
	const registry = createRegistry();
	registry.install(CodingTools);
	registry.install(Codemode);
	registry.install(extension);
	const { harness } = await openStore(
		new MemoryStorage(),
		{ registry, models: createModels() },
		ctx,
	);
	t.after(() => harness.close(ctx));
	await harness.commit(
		(tx) =>
			options.set(tx, {
				designer: "designer/chosen:high",
				coordinator: "lane/coordinator",
				worker: "lane/worker",
				verifier: "other/verifier",
				architecture_seat_1: "seat/one",
				architecture_seat_2: "seat/two",
				architecture_judge: "judge/one",
			}),
		ctx,
	);
	const create = async () =>
		harness.createConversation(
			{
				ownership: { kind: "ownerless" },
				agent: await harness.commit((tx) => entry(tx), ctx),
			},
			ctx,
		);
	const conversation = await create();
	const agent = await conversation.agent(ctx);
	assert.equal(agent.thinkingLevel, "high");
	assert.deepEqual(agent.model, { provider: "designer", modelId: "chosen" });
	const tools = agent.tools.map((tool) => tool.name);
	for (const allowed of [
		"ground",
		"propose",
		"arena",
		"playbook",
		"principle",
		"bash",
		"read",
		"codemode",
	])
		assert.ok(tools.includes(allowed), allowed);
	for (const denied of [
		"assign",
		"merge",
		"finish",
		"verdict",
		"judge",
		"ask",
		"edit",
		"write",
	])
		assert.ok(!tools.includes(denied), denied);
	assert.ok(agent.extensions.some((ext) => ext.name === "keel"));

	const setDesigner = (designer: string) =>
		harness.commit(async (tx) => {
			await options.set(tx, { ...(await options.get(tx)), designer });
		}, ctx);
	await setDesigner("designer/chosen");
	const plain = await create();
	assert.equal((await plain.agent(ctx)).thinkingLevel, "off");
});

test("Keel bounds direct and nested bash without capping explicit timeouts or changing other agents", async (t) => {
	const registry = createRegistry();
	for (const ext of [CodingTools, Codemode, extension]) registry.install(ext);
	const provider = fauxProvider();
	const models = createModels();
	models.setProvider(provider.provider);
	const env = new NodeExecutionEnv({ cwd: process.cwd() });
	const exec = t.mock.method(env, "exec");
	const { harness } = await openStore(
		new MemoryStorage(),
		{ registry, models, env: () => env },
		ctx,
	);
	t.after(() => harness.close(ctx));
	harness.resume();
	for (const keel of [true, false]) {
		const chat = await harness.createConversation(
			{
				ownership: { kind: "ownerless" },
				agent: {
					model: {
						provider: provider.provider.id,
						modelId: provider.getModel().id,
					},
					extensions: [CodingTools, Codemode, ...(keel ? [extension] : [])],
				},
			},
			ctx,
		);
		provider.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("bash", { command: ": direct" }),
					fauxToolCall("codemode", {
						code: 'return await tools.bash({command: ": nested"})',
					}),
					fauxToolCall("bash", { command: ": build", timeout: 3600 }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Done"),
		]);
		await (
			await chat.submit({ type: "input", content: "Run the checks." }, ctx)
		).wait(ctx);
		assert.deepEqual(
			Object.fromEntries(
				exec.mock.calls.map(({ arguments: [command, opts] }) => [
					command,
					opts?.timeout,
				]),
			),
			{
				": direct": keel ? 300 : undefined,
				": nested": keel ? 300 : undefined,
				": build": 3600,
			},
		);
		exec.mock.resetCalls();
	}
});
