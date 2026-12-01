import assert from "node:assert/strict";
import { test } from "node:test";
import { modelChoice } from "tau";

test("modelChoice reads a thinking suffix and clears thinking without one", () => {
	for (const level of [
		"off",
		"minimal",
		"low",
		"medium",
		"high",
		"xhigh",
		"max",
	]) {
		assert.deepEqual(modelChoice(`p/m:${level}`), {
			model: { provider: "p", modelId: "m" },
			thinkingLevel: level,
		});
	}
	assert.deepEqual(modelChoice("p/m"), {
		model: { provider: "p", modelId: "m" },
		thinkingLevel: null,
	});
});

test("modelChoice keeps model ID colons that are not thinking suffixes", () => {
	assert.deepEqual(modelChoice("ollama/llama3:8b"), {
		model: { provider: "ollama", modelId: "llama3:8b" },
		thinkingLevel: null,
	});
	assert.deepEqual(modelChoice("bedrock/x-v1:0"), {
		model: { provider: "bedrock", modelId: "x-v1:0" },
		thinkingLevel: null,
	});
	assert.deepEqual(modelChoice("ollama/llama3:8b:low"), {
		model: { provider: "ollama", modelId: "llama3:8b" },
		thinkingLevel: "low",
	});
});

test("modelChoice keeps slashes in model IDs with a thinking suffix", () => {
	assert.deepEqual(modelChoice("openrouter/anthropic/claude:max"), {
		model: { provider: "openrouter", modelId: "anthropic/claude" },
		thinkingLevel: "max",
	});
});
