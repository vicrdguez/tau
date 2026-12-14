import type { Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import {
	AgentDoc,
	type AgentState,
	type Cursor,
	LiveDoc,
	type LiveState,
	type ModelRef,
} from "@earendil-works/pi-durable";
import { conversationName } from "../store/index.js";
import type { OpenProject } from "./projects.js";
import { readBudget } from "./read-budget.js";

function modelSummary(
	models: Models,
	assignment: ModelRef | undefined,
	sample: LiveState["contextUsage"],
) {
	if (assignment === undefined) return {};
	const { provider, modelId } = assignment;
	const model = `${provider}/${modelId}`;
	const windowTokens = models.getModel(provider, modelId)?.contextWindow;
	if (
		windowTokens === undefined ||
		!Number.isSafeInteger(windowTokens) ||
		windowTokens <= 0
	)
		return { model };
	const valid =
		sample?.model === model &&
		Number.isSafeInteger(sample.tokens) &&
		sample.tokens > 0 &&
		typeof sample.estimated === "boolean";
	return {
		model,
		contextUsage: valid
			? { windowTokens, usedTokens: sample.tokens, estimated: sample.estimated }
			: { windowTokens },
	};
}

export function conversationSummary(
	models: Models,
	live: LiveState | undefined,
	agent: AgentState | undefined,
) {
	const state =
		live?.run !== undefined
			? "running"
			: live?.runFailure !== undefined
				? "failed"
				: "idle";
	return {
		state,
		thinkingLevel: agent?.thinkingLevel,
		runFailureReason: state === "failed" ? live?.runFailure?.reason : undefined,
		...modelSummary(models, agent?.model, live?.contextUsage),
	};
}

export async function readConversationPage(
	open: OpenProject,
	models: Models,
	limit: number,
	position: Cursor | undefined,
	context: Context,
) {
	const { harness } = open.store;
	const signal = context.abortSignal;
	const betweenSummaries = readBudget(signal);
	signal?.throwIfAborted();
	const scanned = await harness.commit(
		(tx) => tx.scanConversations({}, limit, position),
		context,
	);
	const items = [];
	for (const record of scanned.items) {
		if (record.id === open.log) continue;
		await betweenSummaries();
		const [live, name, agent] = await Promise.all([
			harness.snapshot(LiveDoc, record.id, context),
			conversationName(harness, record.id, context),
			harness.snapshot(AgentDoc, record.id, context),
		]);
		items.push({
			conversation: record.id,
			...(name === undefined ? {} : { name }),
			...(record.owner === undefined ? {} : { owner: record.owner }),
			...conversationSummary(models, live, agent),
		});
	}
	signal?.throwIfAborted();
	return { items, next: scanned.next };
}
