import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "tau/chord";
import {
	Codemode,
	CodingTools,
	createRegistry,
	MemoryStorage,
} from "tau/durable";
import { createModels, openStore } from "tau/testing";
import { entry, extension, options } from "../src/index.ts";

test("the public workflow entry starts a designer with its own model and coding tools", async (t) => {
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
				design: "lane/design:low",
				build: "lane/build",
				verify: "lane/verify",
				queue: "lane/queue",
				designer: "designer/chosen:high",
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
	for (const allowed of ["ground", "dispatch", "bash", "read", "codemode"])
		assert.ok(tools.includes(allowed), allowed);
	for (const denied of ["publish_build", "publish_verdict", "edit", "write"])
		assert.ok(!tools.includes(denied), denied);
	assert.deepEqual(
		agent.extensions.map((ext) => ext.name).sort(),
		[CodingTools.name, Codemode.name, "keel"].sort(),
	);

	const setDesigner = (designer: string) =>
		harness.commit(async (tx) => {
			await options.set(tx, { ...(await options.get(tx)), designer });
		}, ctx);
	await setDesigner("designer/chosen");
	const plain = await create();
	assert.equal((await plain.agent(ctx)).thinkingLevel, "off");
});
