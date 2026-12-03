import { LiveDoc, type Submission, type Tx } from "tau/durable";

const MAX_EXCERPT = 500;

function excerpt(text: string): string {
	return text.length > MAX_EXCERPT
		? `${text.slice(0, MAX_EXCERPT).trimEnd()}…`
		: text;
}

const labels = new Map([
	["aborted", "The run was aborted"],
	["model_error", "The model request failed"],
	["no_model", "No model is available"],
	["nothing_to_answer", "The conversation has nothing to answer"],
	["reset", "The conversation was reset"],
]);

export function describeRunFailure({
	reason,
	detail,
}: {
	reason: string;
	detail?: unknown;
}): string {
	const code = excerpt(reason.trim());
	const label = labels.get(code) ?? "The run ended without an answer";
	const suffix = code ? ` (${code})` : "";
	const text =
		typeof detail === "string" ? detail.replace(/\s+/g, " ").trim() : "";
	const diagnostic =
		suffix && text.endsWith(suffix) ? text.slice(0, -suffix.length) : text;
	const normalized = diagnostic.toLowerCase().replace(/[.!?]+$/, "");
	if (
		normalized &&
		normalized !== code.toLowerCase() &&
		normalized !== label.toLowerCase()
	)
		return `${excerpt(diagnostic)}${suffix}`;
	return `${label}${suffix}.`;
}

type Unanswered = Extract<
	Awaited<ReturnType<Submission["wait"]>>,
	{ status: "unanswered" }
>;

export async function submissionFailure(
	tx: Tx,
	settled: Unanswered,
): Promise<string> {
	const summary = describeRunFailure(settled);
	if (settled.reason !== "model_error") return summary;
	const { runFailure } = await tx.doc(LiveDoc, settled.conversationId);
	if (!runFailure?.inputs.includes(settled.id)) return summary;
	const [entry] = (
		await tx.scanEntries({ conversationId: settled.conversationId }, 1)
	).items;
	if (entry?.byTaskId !== runFailure.taskId) return summary;
	const assistant = entry.model?.find(
		(m) => m.role === "assistant" && m.stopReason === "error",
	);
	if (assistant?.role !== "assistant") return summary;
	const explanation = assistant.diagnostics?.find(
		(d) => d.type === "user_facing_error",
	)?.details?.explanation;
	return typeof explanation === "string" && explanation.trim()
		? `${summary}\n${excerpt(explanation.trim())}`
		: summary;
}
