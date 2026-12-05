import { type DecisionId, decision } from "tau";
import type { Tx } from "tau/durable";
import type { Action } from "./machine.ts";
import { BasisEntry, bound, DocumentEntry, type Work } from "./work.ts";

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
async function feedback(tx: Tx, id: DecisionId) {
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
	const before =
		previous && (await tx.entry(DocumentEntry, previous))?.data.text;
	if (previous && before === undefined)
		throw Error("Previous proposal is missing.");
	const notes = id && (await feedback(tx, id));
	return [
		`# ${w.name} · design review ${w.design.rounds.length + (pending?.at === "review" ? 2 : 1)}`,
		before !== undefined && `Changes\n${changeSummary(before, document)}`,
		notes && `Owner notes\n${notes}`,
		report && `Challenger\n${report}`,
		document,
	]
		.filter(Boolean)
		.join("\n\n");
}
export async function renderBasis(
	tx: Tx,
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
				text: `Start a new work for parked item ${b.item}, or leave it parked.`,
			};
		case "stuck":
			return { title: `${w.name} is stuck`, text: b.reason };
		default:
			throw Error(`Unsupported decision: ${b.kind}`);
	}
}
export async function renderMessage(tx: Tx, w: Work, m: Message) {
	switch (m.kind) {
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
		default:
			throw Error(`Unsupported message: ${m.kind}`);
	}
}
