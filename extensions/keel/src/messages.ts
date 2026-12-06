import { conversationName, type DecisionId, decision } from "tau";
import type { ConversationId, EntryId, Tx } from "tau/durable";
import { handoverItems, originText } from "./backlog.ts";
import type { Action } from "./machine.ts";
import { workRef } from "./shell.ts";
import {
	type ArenaResult,
	BasisEntry,
	bound,
	DocumentEntry,
	ProofEntry,
	type Work,
	type WorkId,
} from "./work.ts";

type Basis = Extract<Action, { do: "ask" }>["basis"];
type Message = Extract<Action, { do: "tell" }>["message"];
function sections(text: string) {
	const parts = new Map<string, string[]>();
	let name = "Introduction",
		fence = "";
	for (const line of text.split(/\r?\n/)) {
		const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
		if (mark) {
			if (!fence) fence = mark;
			else if (mark.startsWith(fence)) fence = "";
		}
		const heading = !fence && /^ {0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line)?.[1];
		if (heading) name = heading;
		const lines = parts.get(name) ?? [];
		lines.push(line);
		parts.set(name, lines);
	}
	return parts;
}
export function changeSummary(before: string, after: string) {
	const old = sections(before),
		next = sections(after);
	const changes: string[] = [];
	for (const [name, lines] of next) {
		if (!old.has(name)) changes.push(`Added: ${name}`);
		else if (lines.join("\n") !== old.get(name)!.join("\n"))
			changes.push(`Changed: ${name}`);
	}
	for (const name of old.keys())
		if (!next.has(name)) changes.push(`Removed: ${name}`);
	return (
		changes.join("\n") ||
		(before === after ? "No changes." : "Section order or formatting changed.")
	);
}
export async function designChanges(
	tx: Tx,
	previous: EntryId | undefined,
	document: string,
) {
	if (previous === undefined) return "";
	const before = await tx.entry(DocumentEntry, previous);
	if (!before) throw Error("Previous proposal is missing.");
	return `Changes\n${changeSummary(before.data.text, document)}`;
}
export async function feedback(tx: Tx, id: DecisionId) {
	const d = await decision(tx, id);
	if (d?.status !== "answered") return "";
	const basis = (await tx.entry(BasisEntry, d.basis))?.data.text ?? "";
	return d.annotations
		.map((n) =>
			[
				n.range && JSON.stringify(basis.slice(n.range.start, n.range.end)),
				n.text,
			]
				.filter(Boolean)
				.join(": "),
		)
		.join("\n");
}
const workTitle = async (tx: Tx, id: WorkId, w: Work) =>
	w.name || (await conversationName(tx, id)) || "Work";
const reviewNumber = (id: DecisionId | null | undefined) =>
	id ? Number(id.slice(id.lastIndexOf("#") + 1)) : 0;
function reviewTitle(w: Work, name: string) {
	const previous =
		w.lastReview ??
		w.asked.design ??
		w.design.rounds.at(-1)?.decision ??
		w.design.bindings.findLast((binding) => binding.decision)?.decision;
	return `${name} · review ${reviewNumber(previous) + 1}`;
}
export async function reviewText(
	tx: Tx,
	work: WorkId,
	w: Work,
	document: string,
	report: string | null,
) {
	const last = w.design.rounds.at(-1),
		pending = w.design.pending;
	const prior =
		pending?.at === "review" && w.asked.design
			? { proposal: pending.proposal, decision: w.asked.design }
			: last;
	const binding = bound(w.design),
		previous = prior?.proposal ?? binding?.document,
		id = prior?.decision ?? binding?.decision;
	const changes = await designChanges(tx, previous, document);
	const notes = id && (await feedback(tx, id));
	return [
		`# ${reviewTitle(w, await workTitle(tx, work, w))}`,
		await originText(tx, w.origin),
		changes,
		notes && `Owner notes\n${notes}`,
		report && `Challenger\n${report}`,
		document,
	]
		.filter(Boolean)
		.join("\n\n");
}
export async function renderBasis(tx: Tx, id: WorkId, w: Work, b: Basis) {
	const name = await workTitle(tx, id, w);
	switch (b.kind) {
		case "design":
			return {
				title: reviewTitle(w, name),
				text:
					b.text ??
					(await reviewText(
						tx,
						id,
						w,
						(await tx.entry(DocumentEntry, b.proposal))!.data.text,
						b.report,
					)),
			};
		case "handover": {
			if (w.delivery.at !== "handover") throw Error("No landed build");
			const { build, landed } = w.delivery;
			const title = `${name} · hand-over`;
			const origin = await originText(tx, w.origin);
			const text = [
				origin && `# ${title}\n\n${origin}`,
				landed.changed
					? `Landed ${landed.sha} on ${build.repo.trunk} from ${landed.from}.`
					: `Trunk already held this change at ${landed.sha}.`,
				...(await Promise.all(
					w.design.bindings.map((binding) =>
						authority(tx, id, w, { binding, ownerFacing: true }),
					),
				)),
				...(await Promise.all(
					(build.proofs ?? []).map(
						async (id) => (await tx.entry(ProofEntry, id))!.data.text,
					),
				)),
				b.review &&
					`Landing verification at ${landed.sha}: ${b.review}\nChecks: ${JSON.stringify(build.receipts?.reports)}`,
				await handoverItems(tx, id),
			]
				.filter(Boolean)
				.join("\n\n");
			return { title, text };
		}
		case "ask":
			return { title: `${name} · question`, text: b.question };
		case "request_cancel":
			return {
				title: `${name} · cancel?`,
				text: "Cancel this work, or continue it unchanged.",
			};
		case "unpark":
			return {
				title: `${name} · start parked item ${b.item}?`,
				text: `Start a new work for parked item ${b.item}, or leave it parked.\n\n${b.text}`,
			};
		case "stuck":
			return { title: `${name} · stuck`, text: b.reason };
	}
}
export const arenaFrame = ({
	question,
	rubric,
}: Pick<ArenaResult, "question" | "rubric">) =>
	`Question\n${question}\n\nRubric\n${rubric}`;
export const candidatesByLetter = (attempts: ArenaResult["attempts"]) =>
	attempts
		.flatMap(({ label, answer }) => (label ? [`## ${label}\n${answer}`] : []))
		.join("\n\n");
export function scorecard(
	result: Pick<ArenaResult, "judgement" | "judgeFailure">,
) {
	const j = result.judgement;
	return j
		? `Judge's recommendation: ${j.base}\nScores: ${Object.entries(j.scores)
				.map(([label, score]) => `${label}: ${score}`)
				.join(", ")}\n\n${j.report}`
		: `No judgement. ${result.judgeFailure ?? ""}`.trim();
}
async function referenceText(tx: Tx, reference: string, ownerFacing: boolean) {
	if (reference.startsWith("git:")) return reference;
	if (reference.startsWith("decision:")) {
		const d = await decision(tx, reference.slice(9) as DecisionId);
		if (d)
			return `the approved design for ${await workRef(tx, d.conversation as WorkId)}, review ${reviewNumber(d.id)}`;
	}
	const m = /^entry:(\d+)\/(\d+)$/.exec(reference);
	if (m) {
		const conversation = Number(m[1]) as ConversationId;
		const name = await conversationName(tx, conversation);
		return ownerFacing
			? `a saved reference in ${name ? `${JSON.stringify(name)} ` : ""}(#${conversation})`
			: `entry ${m[2]} in #${conversation}${name ? ` (${JSON.stringify(name)})` : ""}`;
	}
	return "a saved reference";
}
export async function authority(
	tx: Tx,
	id: WorkId,
	w: Work,
	{
		proposal,
		binding = bound(w.design)!,
		ownerFacing = false,
	}: {
		proposal?: string;
		binding?: NonNullable<ReturnType<typeof bound>>;
		ownerFacing?: boolean;
	} = {},
) {
	const document =
		proposal ?? (await tx.entry(DocumentEntry, binding.document))!.data.text;
	const work = await workRef(tx, id, w.name);
	const header =
		binding.route === "reference"
			? `Design for ${work} settled by reference ${await referenceText(tx, binding.reference, ownerFacing)}`
			: `Approved design for ${work}, review ${reviewNumber(binding.decision)}`;
	return [
		`${header} · playbook ${w.design.playbook}`,
		binding.decision && (await feedback(tx, binding.decision)),
		document,
	]
		.filter(Boolean)
		.join("\n\n");
}
export async function renderMessage(
	tx: Tx,
	id: WorkId,
	w: Work,
	m: Message,
): Promise<string> {
	const b = "build" in w.delivery && w.delivery.build;

	switch (m.kind) {
		case "binding": {
			if (!b) throw Error("No build for binding");
			const document =
				m.text ??
				(await tx.entry(DocumentEntry, bound(w.design)!.document))!.data.text;
			return [
				m.text === undefined &&
					(await designChanges(
						tx,
						w.design.bindings.at(-2)?.document,
						document,
					)),
				await authority(tx, id, w, { proposal: document }),
				`Build ${b.branch} at ${b.head}. Trunk ${b.trunk}. Repository ${b.repo.root}. Checks: ${JSON.stringify(b.checks)}`,
			]
				.filter(Boolean)
				.join("\n\n");
		}
		case "filed":
		case "routed":
			return m.text;
		case "assign": {
			const worker =
				b &&
				Object.entries(b.workers).find(([, r]) => r.tasks.at(-1) === m.task);
			if (!worker || !worker[1].worktree)
				throw Error("Missing worker checkout");
			const { path, branch, base, from } = worker[1].worktree;
			return `${m.text}\n\n${worker[0]} · ${path} · ${branch} from ${from} at ${base}`;
		}
		case "settled":
			return `${m.about.role === "worker" ? m.about.label : m.about.role}: ${m.failure ?? m.answer}`;
		case "merge_result":
			return `Merge of ${m.worker}: ${JSON.stringify(m.result)}`;
		case "landed":
			return `Landing returned: ${JSON.stringify(m.result)}`;
		case "verified":
			return `Full build ${m.outcome}: ${m.text}`;
		case "arena_done":
			return [
				`Arena ${m.n}`,
				...m.result.attempts.map(
					({ label, seat, model, conversation, answer, error }) =>
						`## ${label ?? "Failed attempt"} (${seat}, ${model}, conversation ${conversation})\n${answer ?? error}`,
				),
				m.result.attempts.some(({ label }) => label)
					? scorecard(m.result)
					: "No candidate answered. Run another arena before proposing.",
			].join("\n\n");
		case "challenged":
			return `The owner's review is open.\n\nChallenger\n${m.report}`;
		case "answered": {
			const d = await decision(tx, m.decision);
			if (!d) throw Error("Missing decision");
			const basis = (await tx.entry(BasisEntry, d.basis))!.data.text;
			const notes = await feedback(tx, d.id);
			const context =
				m.key.startsWith("question:") || m.key.startsWith("stuck:")
					? basis
					: d.title;
			return [`Owner chose ${m.choice}: ${context}`, notes]
				.filter(Boolean)
				.join("\n\n");
		}
	}
}
