import {
	conversationName,
	type DecisionId,
	type DecisionPublication,
	decision,
} from "tau";
import type { ConversationId, EntryId, Tx } from "tau/durable";
import { handoverItems, originText } from "./backlog.ts";
import { addedChecks, parseChecks } from "./checks.ts";
import {
	type Action,
	cleanupLines,
	mergeMembers,
	publicationText,
} from "./machine.ts";
import { workRef, workTitle } from "./shell.ts";
import {
	ArenaEntry,
	type ArenaResult,
	BasisEntry,
	type Binding,
	bound,
	DocumentEntry,
	ProofEntry,
	type Proposal,
	ReportEntry,
	type Role,
	revision,
	TaskEntry,
	type Work,
	type WorkId,
} from "./work.ts";

type Basis = Extract<Action, { do: "ask" }>["basis"];
export type RenderedBasis = {
	title: string;
	text: string;
	publication?: DecisionPublication;
};
type Tell = Extract<Action, { do: "tell" }>;
function* documentLines(text: string) {
	let fence = "";
	for (const line of text.split(/\r?\n/)) {
		const [, mark, rest] = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line) ?? [];
		const fenced = Boolean(fence || mark);
		if (mark) {
			if (!fence) fence = mark;
			else if (mark.startsWith(fence) && !rest?.trim()) fence = "";
		}
		const heading = fenced
			? null
			: /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/.exec(line);
		yield {
			line,
			fenced,
			level: heading?.[1]?.length ?? 0,
			title: heading?.[2]?.replace(/(?:^|[ \t]+)#+$/, "") ?? "",
		};
	}
}
export function designPrinciples(text: string) {
	const names = new Set<string>();
	let listed = false;
	for (const { line, fenced, level, title } of documentLines(text)) {
		if (level === 1 || level === 2)
			listed = level === 2 && title === "Principles that shaped this";
		if (!listed || fenced) continue;
		const name = /^[ \t]*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)?`([^`]+)`/.exec(
			line,
		)?.[1];
		if (name) names.add(name);
	}
	return names;
}
function sections(text: string) {
	const parts = new Map<string, string[]>();
	let name = "Introduction";
	for (const { line, title } of documentLines(text)) {
		if (title) name = title;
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
	proposal: Proposal,
) {
	if (previous === undefined) return "";
	const before = await tx.entry(DocumentEntry, previous);
	if (!before) throw Error("Previous proposal is missing.");
	const { text, details } = before.data;
	const changes =
		text === proposal.text && details !== proposal.details
			? "Builder details changed."
			: changeSummary(text, proposal.text);
	return `Changes\n${changes}`;
}
export const buildDocument = ({ text, details }: Proposal) =>
	details
		? `${text}\n\n## Builder details\n\nThe coordinator owns the build plan. Builder details are guidance the coordinator may change. The design takes precedence if it conflicts with these details.\n\n${details}`
		: text;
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
const reviewNumber = (id: DecisionId | null | undefined) =>
	id ? Number(id.slice(id.lastIndexOf("#") + 1)) : 0;
const list = new Intl.ListFormat("en");
function reviewGuidance(w: Work) {
	const reads = w.guidance.filter((g) => g.role === "designer");
	const playbooks = reads
		.filter((g) => g.kind === "playbook")
		.map((g) => g.name);
	const principles = reads
		.filter((g) => g.kind === "principle")
		.map((g) => g.name);
	return `Guidance: playbook ${w.design.playbook}, chosen at Ground. The designer read ${list.format(playbooks) || "no playbooks"}. Principles read: ${list.format(principles) || "none"}.`;
}
const roles = {
	designer: "Designer",
	coordinator: "Coordinator",
	worker: "Workers",
	verifier: "Verifiers",
	seat: "Arena seats",
	judge: "Judges",
	challenger: "Challengers",
} satisfies Record<Role, string>;
function handoverGuidance(w: Work) {
	const lines = Object.entries(roles).flatMap(([role, label]) => {
		const names = [
			...new Set(w.guidance.filter((g) => g.role === role).map((g) => g.name)),
		];
		return names.length ? [`${label}: ${names.join(", ")}.`] : [];
	});
	return lines.length ? ["Guidance read", ...lines].join("\n") : "";
}
async function arenaSummary(tx: Tx, w: Work) {
	const lines = await Promise.all(
		(w.arenas ?? []).map(async (id) => {
			const { lead, brief, attempts, judgement } = (await tx.entry(
				ArenaEntry,
				id,
			))!.data;
			const seats = [
				...new Map(attempts.map(({ seat, model }) => [seat, model])),
			]
				.map(([seat, model]) => `${seat} (${model})`)
				.join(", ");
			const pick =
				"rubric" in brief
					? judgement
						? `judge pick ${judgement.base}`
						: "no judge pick"
					: "answers only";
			return `- ${brief.kind} by ${lead} · ${seats} · ${pick}`;
		}),
	);
	return lines.length ? ["Arenas", ...lines].join("\n") : "";
}
async function previousPublication(tx: Tx, id: WorkId, w: Work) {
	if (w.designHead !== undefined) return w.designHead;
	// Legacy work only proves a predecessor through its last approved precedent.
	const binding = bound(w.design);
	if (
		binding?.route !== "precedent" ||
		!binding.decision ||
		w.lastReview !== binding.decision ||
		w.design.rounds.length
	)
		return undefined;
	const d = await decision(tx, binding.decision);
	if (
		d?.status !== "answered" ||
		d.choice !== "approve" ||
		d.id !== binding.decision ||
		d.subject !== `keel:${id}:design` ||
		d.conversation !== id
	)
		return undefined;
	const basis = await tx.entry(BasisEntry, d.basis);
	if (basis?.conversationId === id) return { decision: d.id, basis: d.basis };
}

const quote = (text: string) => `> ${text.replace(/\r\n|\r|\n/g, "$&> ")}`;
export async function composeReview(
	tx: Tx,
	work: WorkId,
	w: Work,
	name: string,
	proposal: Proposal,
	{ resolution, reopened }: { resolution?: string; reopened?: true } = {},
): Promise<RenderedBasis> {
	const last = w.design.rounds.at(-1),
		pending = w.design.pending;
	const prior =
		pending?.at === "review" && w.asked.design
			? { proposal: pending.proposal, decision: w.asked.design }
			: last;
	const binding = bound(w.design),
		previousProposal = prior?.proposal ?? binding?.document,
		id = prior?.decision ?? binding?.decision;
	const question = w.design.route?.route === "question";
	const changes =
		!question &&
		!reopened &&
		(await designChanges(tx, previousProposal, proposal));
	const notes = (!question || prior) && id && (await feedback(tx, id));
	const checks =
		w.delivery.at === "unbuilt" && w.checksFile !== undefined
			? parseChecks(w.checksFile)
			: undefined;
	const number = reviewNumber(w.lastReview) + 1;
	const title = `${name || "Work"} · ${question ? "decision" : "review"} ${number}`;
	const context = [
		reopened &&
			"Reopened from the backlog. This is the complete saved revision.",
		w.checksAdded
			? addedChecks(w.checksAdded)
			: checks &&
				!("invalid" in checks) &&
				`Keel will add .keel/checks.json: ${checks.map(({ id }) => id).join(", ")} if missing at build start.`,
		await originText(tx, w.origin),
		w.extraChecks?.length &&
			`Additional checks: ${w.extraChecks.map((c) => c.id).join(", ")}.`,
		!question && reviewGuidance(w),
		!question && (await arenaSummary(tx, w)),
		changes,
		notes && `${reopened ? "Owner's deferral notes" : "Owner notes"}\n${notes}`,
		resolution && `Challenge resolved\n${resolution}`,
		proposal.details &&
			`Builder details (${proposal.details.trim().split(/\s+/).length} words) go to the build with this design.`,
	];
	let text = `# ${title}\n\n`;
	for (const block of context) if (block) text += `${quote(block)}\n\n`;
	const start = text.length;
	text += proposal.text;
	const previous =
		w.design.route?.route === "precedent"
			? await previousPublication(tx, work, w)
			: undefined;
	return {
		title,
		text,
		...(previous !== undefined && {
			publication: {
				document: `keel:design:${work}`,
				number,
				body: { start, end: text.length },
				previous,
			},
		}),
	};
}
export async function renderBasis(
	tx: Tx,
	id: WorkId,
	w: Work,
	b: Exclude<Basis, { kind: "design" }>,
): Promise<RenderedBasis> {
	const name = await workTitle(tx, id);
	switch (b.kind) {
		case "handover": {
			if (w.delivery.at !== "handover") throw Error("No landed build");
			const { build, landed } = w.delivery;
			const title = `${name} · hand-over`;
			if (!build.report || !build.receipts)
				throw Error("No report or receipts for the landed build.");
			const { reports } = build.receipts;
			const designs = await Promise.all(
				w.design.bindings.map((binding) => designLine(tx, binding)),
			);
			const last = bound(w.design);
			const principles =
				last && !last.decision
					? sections(
							(await tx.entry(DocumentEntry, last.document))!.data.text,
						).get("Principles that shaped this")
					: undefined;
			const proofs = await Promise.all(
				(build.proofs ?? []).map(
					async (id) => (await tx.entry(ProofEntry, id))!.data,
				),
			);
			const passes = new Set(
				proofs.filter(
					(p) => p.subject.startsWith("merge of ") && p.outcome === "pass",
				),
			);
			const verification = ["Verification:"];
			if (passes.size > 8)
				verification.push(`- ${passes.size} item verifications passed.`);
			for (const proof of proofs) {
				if (passes.size > 8 && passes.has(proof)) continue;
				const { subject, outcome, verifier } = proof;
				verification.push(
					`- ${subject.slice(0, 1).toUpperCase()}${subject.slice(1)}: ${outcome} (#${verifier}).`,
				);
			}
			const text = [
				`# ${title}`,
				await originText(tx, w.origin),
				landed.changed
					? build.repo.github
						? `Prepared ${landed.sha.slice(0, 7)} on origin/${build.repo.trunk} from ${landed.from.slice(0, 7)}.`
						: `Landed ${landed.sha.slice(0, 7)} on ${build.repo.trunk} from ${landed.from.slice(0, 7)}.`
					: `Trunk already held this change at ${landed.sha.slice(0, 7)}.`,
				"## Coordinator's report",
				(await tx.entry(ReportEntry, build.report))!.data.text,
				"## Decisions",
				designs.join("\n"),
				...(w.design.decisions ?? []).map(
					({ item, note }) => `- Item ${item}. ${note}`,
				),
				principles?.join("\n").trim(),
				landed.changed &&
					(build.repo.github
						? `Accept to publish this commit to origin/${build.repo.trunk} and update the promotion pull request into ${build.repo.base}. Only a human merges it.`
						: "This handover stays local. Keel will not open a pull request."),
				w.checksAdded && addedChecks(w.checksAdded),
				await arenaSummary(tx, w),
				`Checks at landing: ${reports.map(({ id, code }) => `${id} ${code === 0 ? "pass" : "fail"}`).join(", ")}.`,
				verification.join("\n"),
				handoverGuidance(w),
				await handoverItems(tx, id),
			]
				.filter(Boolean)
				.join("\n\n");
			return { title, text };
		}
		case "request_cancel":
			return {
				title: `${name} · cancel?`,
				text: [
					b.resumeDesigner
						? "Cancel this work, or return to the designer."
						: "Cancel this work, or continue it unchanged.",
					b.reason,
				]
					.filter(Boolean)
					.join("\n\n"),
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
	if (reference.startsWith("git:")) return `to ${reference}`;
	if (reference.startsWith("decision:")) {
		const d = await decision(tx, reference.slice(9) as DecisionId);
		if (d)
			return `to the approved design for ${await workRef(tx, d.conversation as WorkId)}, review ${reviewNumber(d.id)}`;
	}
	const m = /^entry:(\d+)\/(\d+)$/.exec(reference);
	if (m) {
		const conversation = Number(m[1]) as ConversationId;
		const name = await conversationName(tx, conversation);
		return ownerFacing
			? `in ${name ? `${JSON.stringify(name)} ` : ""}(#${conversation})`
			: `to entry ${m[2]} in #${conversation}${name ? ` (${JSON.stringify(name)})` : ""}`;
	}
	return "to a saved design";
}
async function designLine(tx: Tx, binding: Binding) {
	if (binding.route === "decide")
		return `Decided within scope: ${binding.reason}`;
	if (binding.route === "question")
		return `Owner decision: ${(await tx.entry(DocumentEntry, binding.document))!.data.text}\n${await feedback(tx, binding.decision!)}`.trimEnd();
	if (binding.route === "reference")
		return `Design: settled by reference ${await referenceText(tx, binding.reference, true)}.`;
	const d = binding.decision && (await decision(tx, binding.decision));
	const notes =
		d && d.status === "answered" && d.annotations.length
			? ", with your notes"
			: "";
	return `Design: approved in review ${reviewNumber(binding.decision)}${notes}.`;
}
export async function designerDraft(tx: Tx, w: Work) {
	const id = revision(w.design);
	if (!id) return;
	const data = (await tx.entry(DocumentEntry, id))!.data;
	const decision =
		w.design.rounds.at(-1)?.decision ?? bound(w.design)?.decision;
	return [
		`Revision ${id}`,
		decision && (await feedback(tx, decision)),
		buildDocument(data),
		...(w.design.decisions ?? []).map(
			({ item, note }) => `Applied choice for item ${item}: ${note}`,
		),
		w.design.pending?.at === "resolve" && w.design.pending.report,
	]
		.filter(Boolean)
		.join("\n\n");
}

export function buildStatus(w: Work, now: number) {
	const d = w.delivery,
		b = "build" in d ? d.build : null;
	const lines = [
		`Delivery: ${d.at}. Design: ${w.design.pending?.at ?? (w.design.reviewRequired ? "review required" : bound(w.design) ? "bound" : "unbound")}.`,
		...Object.entries(w.activeArenas).map(
			([id, a]) => `Active ${a.kind} arena ${id} for the ${a.lead}.`,
		),
		...(w.design.decisions ?? []).map(
			({ item, note }) => `Applied to item ${item}: ${note}`,
		),
	];
	for (const item of w.design.escalated ?? [])
		lines.push(`Awaiting design decision on item ${item}.`);
	for (const key of Object.keys(w.asked)) lines.push(`Owner decision: ${key}.`);
	if (d.at === "closed") {
		lines.push(`Outcome: ${d.outcome}.`);
		if (d.landed)
			lines.push(
				`${d.build?.repo.github && d.outcome !== "accepted" ? "Prepared" : "Landed"}: ${d.landed.sha}.`,
			);
		const publication = publicationText(d.publication);
		if (publication) lines.push(publication);
		if (d.cleanup) lines.push(...cleanupLines(d.cleanup));
	}
	if (!b) return lines.join("\n");
	lines.push(
		`Build ${b.head}. Checks: ${b.checks.map((c) => c.id).join(", ")}.`,
	);
	if (b.receipts?.sha === b.head)
		lines.push(
			...b.receipts.reports.map(
				(r) =>
					`${r.id}: ${r.code === 0 ? "pass" : "fail"}${r.reusedFrom ? ` from ${r.reusedFrom}` : ""}`,
			),
		);
	if (b.merging) lines.push(`Verifying ${mergeMembers(b.merging).join(", ")}.`);
	for (const slot of b.queue) {
		const members = mergeMembers(slot),
			label = members.join(", ");
		const at = b.queuedAt?.[members[0]!];
		lines.push(
			`Queued: ${label}${at === undefined ? "" : ` for ${Math.max(0, Math.floor((now - at) / 1000))}s`}.`,
		);
	}
	for (const [label, r] of Object.entries(b.workers)) {
		const state = r.busy
			? "running"
			: r.merged
				? `merged ${r.merged.slice(0, 7)}`
				: (r.lastReturn?.kind ?? "reported");
		lines.push(`${label} ${state} · task ${r.tasks.at(-1)}`);
	}
	return lines.join("\n");
}

export async function authority(tx: Tx, id: WorkId, w: Work) {
	const document = (await tx.entry(DocumentEntry, bound(w.design)!.document))!;
	return headed(tx, id, w, document.data.text);
}
async function headed(tx: Tx, id: WorkId, w: Work, document: string) {
	const binding = bound(w.design)!;
	const work = await workRef(tx, id);
	const header =
		binding.route === "reference"
			? `Design for ${work} settled by reference ${await referenceText(tx, binding.reference, false)}`
			: binding.route === "decide"
				? `Design for ${work} decided within scope. ${binding.reason}`
				: `Approved design for ${work}, review ${reviewNumber(binding.decision)}`;
	const prior: string[] = [];
	if (binding.route === "question") {
		for (const prev of w.design.bindings.slice(0, -1).reverse()) {
			const data = (await tx.entry(DocumentEntry, prev.document))!.data;
			prior.unshift(
				data.text,
				prev.decision ? await feedback(tx, prev.decision) : "",
			);
			if (prev.route !== "question") break;
		}
	}
	return [
		`${header} · playbook ${w.design.playbook}`,
		...prior,
		...(w.design.decisions ?? []).map(
			({ item, note }) => `Applied choice for item ${item}: ${note}`,
		),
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
	{ message: m, to }: Tell,
): Promise<string> {
	const b = "build" in w.delivery && w.delivery.build;

	switch (m.kind) {
		case "binding": {
			if (!b) throw Error("No build for binding");
			const proposal =
				m.text === undefined
					? (await tx.entry(DocumentEntry, bound(w.design)!.document))!.data
					: undefined;
			return [
				proposal &&
					(await designChanges(
						tx,
						w.design.bindings.at(-2)?.document,
						proposal,
					)),
				await headed(tx, id, w, proposal ? buildDocument(proposal) : m.text!),
				`Build ${b.branch} at ${b.head}. Trunk ${b.trunk}. Repository ${b.repo.root}. Checks: ${JSON.stringify(b.checks)}`,
			]
				.filter(Boolean)
				.join("\n\n");
		}
		case "routed":
			return `${m.text}\n\n${m.action === "design" ? "Design change requested by the coordinator" : `Designer chose ${m.action}`}.\n${m.note}`;
		case "filed":
		case "checks_needed":
			return m.text;
		case "steer":
			return m.text;
		case "worker_notice": {
			const heading = {
				late_answer: "Late answer",
				not_delivered: "Steer not delivered",
				unanswered: "Steer got no answer",
			}[m.notice];
			return `${heading} from ${m.from.label} (conversation ${m.from.conversation}): ${m.text}`;
		}
		case "assign": {
			const r = b && typeof to !== "string" && b.workers[to.label];
			if (!r || !r.worktree) throw Error("Missing worker checkout");
			const texts = await Promise.all(
				r.tasks.map(
					async (task) => (await tx.entry(TaskEntry, task))!.data.text,
				),
			);
			const current = texts.pop()!;
			const { path, branch, base, from } = r.worktree;
			return [
				current,
				...texts.map((text, i) => `Previous task ${i + 1}: ${text}`),
				...(r.report === undefined ? [] : [`Previous report: ${r.report}`]),
				...(r.lastReturn
					? [`Latest merge result: ${JSON.stringify(r.lastReturn)}`]
					: []),
				`${to.label} · ${path} · ${branch} from ${from} at ${base}`,
			].join("\n\n");
		}
		case "settled":
			return `${m.about.role === "worker" ? m.about.label : m.about.role}: ${m.failure ?? m.answer}`;
		case "resend": {
			const notes = await feedback(tx, m.decision);
			return [m.texts.join("\n\n---\n\n"), notes && `Owner notes\n${notes}`]
				.filter(Boolean)
				.join("\n\n");
		}
		case "merge_result":
			return `Merge of ${m.members.join(", ")}: ${JSON.stringify(m.result)}`;
		case "landed":
			return `Landing returned: ${JSON.stringify(m.result)}`;
		case "verified":
			return `Full build ${m.outcome}: ${m.text}`;
		case "arena_done":
			return [
				`Arena ${m.n} · ${m.result.brief.kind}`,
				...m.result.attempts.map(
					({ job, label, seat, model, conversation, answer, error }) =>
						`## ${label ?? (answer === null ? "Failed attempt" : "Answer")} (${seat === "explorer" ? `task ${job}, ` : ""}${seat}, ${model}, conversation ${conversation})\n${answer ?? error}`,
				),
				"rubric" in m.result.brief &&
					(m.result.attempts.some(({ label }) => label)
						? scorecard(m.result)
						: "No candidate answered."),
			]
				.filter(Boolean)
				.join("\n\n");
		case "challenged":
			return `Private challenge. No review has opened. Read \`read_design\`, address each finding and include your response in \`resolution\` when you resubmit.\n\n${m.report}`;
		case "answered": {
			const d = await decision(tx, m.decision);
			if (!d) throw Error("Missing decision");
			const basis = m.resumeDesigner
				? (await tx.entry(BasisEntry, d.basis))!.data.text
				: undefined;
			const notes = await feedback(tx, d.id);
			return [`Owner chose ${m.choice}: ${d.title}`, basis, notes]
				.filter(Boolean)
				.join("\n\n");
		}
	}
}
