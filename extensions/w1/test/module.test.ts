import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentChange, Extension, JsonObject, Tx } from "tau/durable";
import type { JsonSchema } from "tau/schema";
import * as W1 from "../src/index.ts";
import { answered, call, subjects, world } from "./setup.ts";

type ExtensionModule = {
	readonly extension: Extension;
	readonly options?: {
		schema: JsonSchema;
		get(tx: Tx): Promise<JsonObject>;
		set(tx: Tx, value: JsonObject): Promise<void>;
	};
	readonly entry?: AgentChange | ((tx: Tx) => Promise<AgentChange>);
};

test("the module is an ExtensionModule with entry, so the host treats it as a workflow", () => {
	const module: ExtensionModule = W1;
	assert.deepEqual(Object.keys(module).sort(), [
		"entry",
		"extension",
		"options",
	]);
	assert.equal(module.extension.name, "w1");
});

test("tool names carry no prefix; every publish is replay-safe, sequential, and for the model only", () => {
	const tools = W1.extension.tools ?? [];
	assert.deepEqual(
		tools.map((tool) => tool.name),
		[
			"publish_design",
			"publish_build",
			"show_diff",
			"show_file",
			"publish_review",
		],
	);
	for (const tool of tools.filter((t) => t.name.startsWith("publish_"))) {
		assert.equal(tool.replay, "safe", tool.name);
		assert.equal(tool.executionMode, "sequential", tool.name);
		assert.deepEqual(tool.callers, ["model"], tool.name);
	}
	assert.ok(
		(W1.extension.tasks ?? []).every((task) =>
			task.definition.name.startsWith("w1."),
		),
	);
	assert.equal(W1.extension.hooks?.length, 1);
});

// Failure cases: the designer loses the chosen level on revise or retains it
// after the suffix is removed on a later revise.
test("revising a design applies the current model choice, including turning thinking off", async (t) => {
	const w = await world();
	t.after(() => w.close());
	await w.setOptions({
		designer: "faux/faux-a",
		implementer: "faux/faux-a",
		reviewer: "faux/faux-b",
	});
	const designer = await w.create();
	const design = subjects(designer).design;
	w.script("designer", call("publish_design", { text: "First draft." }));
	await w.submit(designer, "Add a --json flag.");
	await w.settle();
	for (const [pass, choice, level] of [
		[1, "faux/faux-b:high", "high"],
		[2, "faux/faux-b", "off"],
	] as const) {
		await w.setOptions({ designer: choice });
		w.script("designer", call("publish_design", { text: `Revision ${pass}.` }));
		answered(await w.reply(design(pass), "revise"));
		await w.settle();
		const agent = await w.agent(designer);
		assert.equal(agent.thinkingLevel, level);
		assert.deepEqual(agent.model, { provider: "faux", modelId: "faux-b" });
	}
});
