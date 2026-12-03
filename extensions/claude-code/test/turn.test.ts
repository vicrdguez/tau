import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type {
	SDKMessage,
	SDKPartialAssistantMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { fauxProvider } from "tau/testing";
import { initialTurn, step } from "../src/turn.ts";

const frames = () =>
	JSON.parse(
		readFileSync(new URL("./fixtures/parallel.json", import.meta.url), "utf8"),
	);
const initial = () => initialTurn(fauxProvider().models[0], ["add"], 0);
test("no tool call is visible until message_stop admits both", () => {
	let state = initial();
	for (const m of frames()) {
		const next = step(state, m);
		state = next.state;
		if (m.event.type === "message_stop") {
			assert.equal(next.decision, "capture");
			assert.deepEqual(
				next.events
					.filter((e) => e.type === "toolcall_end")
					.map((e) => e.toolCall.arguments),
				[
					{ a: 19, b: 23 },
					{ a: 71, b: 7 },
				],
			);
		} else {
			assert.equal(next.decision, "continue");
			assert.ok(next.events.every((e) => !e.type.startsWith("toolcall")));
			assert.ok(!state.message.content.some((b) => b.type === "toolCall"));
		}
	}
});
for (const kind of [
	"bad JSON",
	"unknown name",
	"duplicate ID",
	"truncated block",
	"non-tool stop",
])
	test(kind + " rejects the entire batch", () => {
		const messages = frames();
		const second = messages.find((m: any) => m.event.index === 2);
		if (kind === "bad JSON")
			messages.find(
				(m: any) => m.event.index === 2 && m.event.delta,
			).event.delta.partial_json = "{";
		if (kind === "unknown name")
			second.event.content_block.name = "mcp__other__add";
		if (kind === "duplicate ID")
			second.event.content_block.id = messages.find(
				(m: any) => m.event.index === 1,
			).event.content_block.id;
		if (kind === "truncated block")
			messages.splice(
				messages.findIndex(
					(m: any) =>
						m.event.index === 2 && m.event.type === "content_block_stop",
				),
				1,
			);
		if (kind === "non-tool stop")
			messages.find(
				(m: any) => m.event.type === "message_delta",
			).event.delta.stop_reason = "end_turn";
		let state = initial(),
			decision: ReturnType<typeof step>["decision"] | undefined;
		for (const m of messages) {
			const next = step(state, m);
			state = next.state;
			decision = next.decision;
			assert.ok(next.events.every((e) => !e.type.startsWith("toolcall")));
			if (decision === "error") break;
		}
		assert.equal(decision, "error");
		if (kind === "non-tool stop")
			assert.equal(
				state.message.errorMessage,
				"Incomplete Claude Code tool batch",
			);
		assert.ok(!state.message.content.some((b) => b.type === "toolCall"));
	});
type StopDetails = Extract<
	SDKPartialAssistantMessage["event"],
	{ type: "message_delta" }
>["delta"]["stop_details"];
const refusalDetails = {
	category: "cyber",
	explanation: "The request could enable cyber harm.",
	fallback_credit_token: "opaque-fixture-token",
	fallback_has_prefill_claim: true,
	recommended_model: "fixture-retry-target",
	type: "refusal",
} satisfies StopDetails;
for (const [name, details, expected, explanation] of [
	[
		"with explanation and category",
		refusalDetails,
		"Claude Code reported a refusal. Category: cyber.",
		"The request could enable cyber harm.",
	],
	[
		"with explanation only",
		{
			...refusalDetails,
			category: null,
			explanation: "This refusal is not due to an overloaded server.",
		},
		"Claude Code reported a refusal.",
		"This refusal is not due to an overloaded server.",
	],
	[
		"with category only",
		{ ...refusalDetails, explanation: null },
		"Claude Code reported a refusal. Category: cyber.",
		undefined,
	],
	[
		"with only opaque details",
		{ ...refusalDetails, explanation: null, category: null },
		"Claude Code reported a refusal.",
		undefined,
	],
	["without details", undefined, "Claude Code reported a refusal.", undefined],
] as const)
	test(`reports a response refusal ${name} without exposing private fields`, () => {
		const messages: SDKMessage[] = JSON.parse(
			readFileSync(new URL("./fixtures/text.json", import.meta.url), "utf8"),
		);
		let state = initial();
		for (const m of messages) {
			if (m.type !== "stream_event") continue;
			const e = m.event;
			if (
				e.type === "content_block_start" &&
				e.content_block.type === "thinking"
			)
				e.content_block.thinking = "private fixture reasoning";
			if (e.type === "message_delta") {
				e.delta.stop_reason = "refusal";
				e.delta.stop_sequence = "raw-fixture-delta";
				if (details !== undefined) e.delta.stop_details = details;
			}
			const next = step(state, m);
			state = next.state;
			if (e.type === "message_stop") {
				assert.equal(next.decision, "error");
				assert.equal(state.message.errorMessage, expected);
				assert.deepEqual(
					state.message.diagnostics,
					explanation
						? [
								{
									type: "user_facing_error",
									timestamp: 0,
									details: { explanation },
								},
							]
						: undefined,
				);
			} else assert.equal(next.decision, "continue");
		}
		assert.equal(state.message.stopReason, "error");
	});
test("reports a refusal and discards the provisional tool batch", () => {
	const messages: SDKMessage[] = frames();
	let state = initial();
	for (const m of messages) {
		if (m.type !== "stream_event") continue;
		if (m.event.type === "message_delta") m.event.delta.stop_reason = "refusal";
		const next = step(state, m);
		state = next.state;
		assert.ok(next.events.every((e) => !e.type.startsWith("toolcall")));
		assert.ok(!state.message.content.some((b) => b.type === "toolCall"));
		if (m.event.type === "message_stop") assert.equal(next.decision, "error");
		else assert.equal(next.decision, "continue");
	}
	assert.equal(state.message.errorMessage, "Claude Code reported a refusal.");
});
for (const [raw, match] of [
	["invalid API key (500)", /subscription|login/i],
	["billing_error: overloaded", /billing/i],
	["prompt is too long", /prompt is too long/i],
	["You've hit your limit", /quota exceeded/i],
	["HTTP 507", /server error/i],
	["The SDK rejected this request.", /^The SDK rejected this request\.$/],
] as const)
	test("failure: " + raw, () => {
		const next = step(initial(), {
			type: "result",
			subtype: "success",
			is_error: true,
			result: raw,
		} as SDKMessage);
		assert.equal(next.decision, "error");
		assert.match(next.state.message.errorMessage!, match);
		if (/key|billing/.test(raw))
			assert.doesNotMatch(next.state.message.errorMessage!, /overloaded|500/);
	});
