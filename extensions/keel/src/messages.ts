import { type DecisionId, decision } from "tau";
import type { EntryId, Tx } from "tau/durable";
import { handoverItems } from "./backlog.ts";
import type { Action } from "./machine.ts";
import {
	type ArenaResult,
	BasisEntry,
	bound,
	DocumentEntry,
	ProofEntry,
	TaskEntry,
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
export async function reviewText(
	tx: Tx,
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
		`# ${w.name} · design review ${w.design.rounds.length + (pending?.at === "review" ? 2 : 1)}`,
		changes,
		notes && `Owner notes\n${notes}`,
		report && `Challenger\n${report}`,
		document,
	]
		.filter(Boolean)
		.join("\n\n");
}
export async function renderBasis(
	tx: Tx,
	id: WorkId,
	w: Work,
	b: Basis,
	prepared?: string,
) {
	switch (b.kind) {
		case "design": {
			const text =
				prepared ??
				(await reviewText(
					tx,
					w,
					(await tx.entry(DocumentEntry, b.proposal))!.data.text,
					b.report,
				));
			return { title: `Review ${w.name}`, text };
		}
		case "handover": {
			if (w.delivery.at !== "handover") throw Error("No landed build");
			const { build, landed } = w.delivery;
			const text = [
				landed.changed
					? `Landed ${landed.sha} on ${build.repo.trunk} from ${landed.from}.`
					: `Trunk already held this change at ${landed.sha}.`,
				...(await Promise.all(
					w.design.bindings.map((binding) =>
						authority(tx, w, undefined, binding),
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
			return { title: `Hand-over: ${w.name}`, text };
		}
		case "reading":
			return {
				title: `Choose a reading for ${w.name}`,
				text: `First: ${b.readings[0]}\nSecond: ${b.readings[1]}`,
			};
		case "ask":
			return { title: b.question, text: b.question };
		case "request_cancel":
			return {
				title: `Cancel ${w.name}?`,
				text: "Cancel this work, or continue it unchanged.",
			};
		case "unpark":
			return {
				title: `Start parked item ${b.item}?`,
				text: `Start a new work for parked item ${b.item}, or leave it parked.\n\n${prepared}`,
			};
		case "stuck":
			return { title: `${w.name} is stuck`, text: b.reason };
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
export async function authority(
	tx: Tx,
	w: Work,
	proposal?: string,
	binding = bound(w.design)!,
) {
	const document =
		proposal ?? (await tx.entry(DocumentEntry, binding.document))!.data.text;
	return [
		`Design ${binding.document} · ${w.design.playbook}`,
		binding.route === "reference" ? binding.reference : binding.decision,
		binding.decision && (await feedback(tx, binding.decision)),
		document,
	]
		.filter(Boolean)
		.join("\n\n");
}
export async function renderMessage(
	tx: Tx,
	w: Work,
	m: Message,
	taskText?: string,
): Promise<string> {
	const b = "build" in w.delivery && w.delivery.build;

	switch (m.kind) {
		case "binding": {
			if (!b) throw Error("No build for binding");
			const document =
				taskText ??
				(await tx.entry(DocumentEntry, bound(w.design)!.document))!.data.text;
			return [
				taskText === undefined &&
					(await designChanges(
						tx,
						w.design.bindings.at(-2)?.document,
						document,
					)),
				await authority(tx, w, document),
				`Build ${b.branch} at ${b.head}. Trunk ${b.trunk}. Repository ${b.repo.root}. Checks: ${JSON.stringify(b.checks)}`,
			]
				.filter(Boolean)
				.join("\n\n");
		}
		case "filed":
		case "routed":
			return taskText!;
		case "assign": {
			const worker =
				b &&
				Object.entries(b.workers).find(([, r]) => r.tasks.at(-1) === m.task);
			if (!worker || !worker[1].worktree)
				throw Error("Missing worker checkout");
			const { path, branch, base, from } = worker[1].worktree;
			return [
				taskText ?? (await tx.entry(TaskEntry, m.task))!.data.text,
				`${worker[0]} · ${path} · ${branch} from ${from} at ${base}`,
			].join("\n\n");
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
		case "continue":
			return "Continue the work from the last owner request.";
		case "answered": {
			const d = await decision(tx, m.decision);
			if (!d) throw Error("Missing decision");
			const basis = (await tx.entry(BasisEntry, d.basis))!.data.text;
			const notes = await feedback(tx, d.id);
			const reading = w.design.pending;
			const context =
				m.key === "reading" && reading?.at === "reading"
					? reading.readings[m.choice === "first" ? 0 : 1]
					: m.key.startsWith("question:") || m.key.startsWith("stuck:")
						? basis
						: d.title;
			return [`Owner chose ${m.choice}: ${context}`, notes]
				.filter(Boolean)
				.join("\n\n");
		}
	}
}
