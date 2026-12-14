import {
	conversationName,
	type DecisionId,
	decision,
	emit,
	prose,
	request,
	role,
	type StartFromReference,
	saveWorkspaceSnapshot,
	setConversationName,
	withdraw,
} from "tau";
import {
	type ConversationId,
	type EntryId,
	LiveDoc,
	type TaskId,
	type Tx,
} from "tau/durable";
import { answer, done, inputKey, message, stop } from "./agent.ts";
import {
	describeItem,
	fileItem,
	filing,
	itemAt,
	itemKey,
	itemNumber,
	saveDesign,
	savedDesignAt,
	settleItems,
} from "./backlog.ts";
import { checksReady } from "./checks.ts";
import { entry as designerSettings } from "./extension.ts";
import { deferredProposal, type Event, mergeMembers, step } from "./machine.ts";
import {
	buildDocument,
	buildStatus,
	composeReview,
	designChanges,
	designPrinciples,
	type RenderedBasis,
	renderBasis,
	renderMessage,
} from "./messages.ts";
import {
	choosingKind,
	configuredSeats,
	options,
	seatOptions,
} from "./options.ts";
import { arena, challenge } from "./procedures/arena.ts";
import { buildTask } from "./procedures/build.ts";
import { close, followUp } from "./procedures/close.ts";
import {
	type ArenaBrief,
	ArenaEntry,
	type ArenaKind,
	type ArenaResult,
	BasisEntry,
	DocumentEntry,
	type GuidanceKind,
	InputEntry,
	ItemEntry,
	type ItemId,
	KeelEvent,
	type Origin,
	ProofEntry,
	type Proposal,
	ReportEntry,
	type RouteAction,
	revision,
	routeActions,
	SeatDoc,
	TaskEntry,
	type Work,
	WorkDoc,
	type WorkId,
} from "./work.ts";

const backlogInput = prose(
	import.meta.dirname,
	"prose/agents/backlog-input.md",
	["item"],
);

export class Refused extends Error {}
export const workTitle = async (tx: Tx, id: WorkId) =>
	(await conversationName(tx, id)) ?? "Work";
export async function workRef(tx: Tx, id: WorkId) {
	return `${JSON.stringify(await workTitle(tx, id))} (#${id})`;
}
export async function savedDesignText(
	tx: Tx,
	work: WorkId,
	decision: DecisionId,
) {
	const proposal = deferredProposal(await tx.doc(WorkDoc, work), decision);
	if (proposal !== undefined)
		return (await tx.entry(DocumentEntry, proposal))!.data.text;
}
export const background = (conversationId: WorkId) =>
	({
		ownership: { kind: "conversation" },
		conversationId,
		background: true,
	}) as const;
type Unstamped<T> = T extends { stamp: number } ? Omit<T, "stamp"> : never;
type Figure = { path: string; alt: string };
export type Command =
	| Exclude<
			Unstamped<Event>,
			{ kind: "propose" | "assign" | "routed" | "unpark" | "finish" | "arena" }
	  >
	| { kind: "file"; text: string; evidence: EntryId }
	| { kind: "route"; item: ItemId; action: RouteAction; note: string }
	| { kind: "unpark"; item: ItemId; cwd: string }
	| { kind: "assign"; text: string; worker?: string }
	| { kind: "verdict"; outcome: "pass" | "block"; text: string }
	| { kind: "status" }
	| {
			kind: "propose";
			document?: string;
			details?: string;
			base?: number;
			edits?: { before: string; after: string }[];
			figures?: Figure[];
			challenge?: boolean;
			resolution?: string;
	  }
	| { kind: "finish"; report: string }
	| {
			kind: "arena";
			arenaKind: ArenaKind;
			replace?: boolean;
			task?: string;
			tasks?: string[];
			rubric?: string;
	  }
	| {
			kind: "judge";
			base: string;
			scores: { candidate: string; score: number }[];
			report: string;
	  };
function arenaBrief({
	arenaKind: kind,
	task,
	tasks,
	rubric,
}: Extract<Command, { kind: "arena" }>): ArenaBrief {
	if (choosingKind(kind)) {
		if (tasks)
			throw new Refused(
				"Choosing arenas do not take tasks. Use a shared task.",
			);
		if (!task || !rubric)
			throw new Refused("Choosing arenas require a task and rubric.");
		return { kind, task, rubric };
	}
	if (rubric) throw new Refused("Gathering arenas do not take a rubric.");
	if (task && !tasks) return { kind, task };
	if (tasks && !task) return { kind, tasks };
	throw new Refused("Gathering arenas need either task or tasks, not both.");
}
async function captureFigures(
	tx: Tx,
	from: ConversationId,
	requested: readonly Figure[],
) {
	const figures: string[] = [];
	let remaining = 16 * 1024 * 1024;
	for (const { path, alt } of requested) {
		try {
			const { id, size } = await saveWorkspaceSnapshot(
				tx,
				from,
				path,
				"image/png",
				remaining,
			);
			remaining -= size;
			figures.push(`![${alt}](attachment:${id})`);
		} catch (error) {
			throw new Refused(`Could not capture figure ${path}: ${String(error)}`);
		}
	}
	return figures;
}

const figureMarker = "{{figure:";
function placeFigures(text: string, figures: readonly string[]) {
	if (!text.includes(figureMarker)) return [text, ...figures].join("\n\n");
	const placed = new Set<number>();
	const rendered = text
		.split(/(\r?\n[ \t]*\r?\n)/)
		.map((part) => {
			if (!part.includes(figureMarker)) return part;
			const match = /^\{\{figure:([1-9]\d*)\}\}$/.exec(part.trim());
			if (!match)
				throw new Refused(
					"Put each numbered figure marker in its own paragraph.",
				);
			const index = Number(match[1]) - 1;
			const image = figures[index];
			if (!image) throw new Refused(`No figure ${match[1]} was supplied.`);
			placed.add(index);
			return image;
		})
		.join("");
	return [rendered, ...figures.filter((_, i) => !placed.has(i))].join("\n\n");
}

export async function publish(
	tx: Tx,
	id: WorkId,
	from: ConversationId,
	command: Command,
	stamp: number,
	now: number,
) {
	const seat = await tx.doc(SeatDoc, from);
	if (command.kind === "unpark") {
		const { item } = command;
		const saved = await savedDesignAt(tx, item);
		if (saved) {
			await transition(
				tx,
				saved.work,
				{ kind: "reopen_design", decision: saved.decision },
				now,
			);
			return `Reopened saved design #${item} for owner review in ${await workRef(tx, saved.work)}.`;
		}
		const row = await itemAt(tx, item);
		if (row?.routing.status !== "parked")
			throw new Refused(`Item #${item} is not parked.`);
		if (!seat.work) await adopt(tx, id, command.cwd, now);
		return transition(
			tx,
			id,
			{
				kind: "unpark",
				item,
				stamp,
				text: await describeItem(tx, await filing(tx, row)),
			},
			now,
			seat.stamp,
		);
	}
	const work = await tx.doc(WorkDoc, id);
	if (command.kind === "file") {
		const { entry, row } = await fileItem(
			tx,
			from,
			id,
			seat.role!,
			command.evidence,
			command.text,
		);
		const item = entry.data.item;
		const d = work.delivery;
		if (d.at === "closed" || d.at === "handover") {
			row.routing = { status: "parked" };
			return `Filed #${item} and parked it.`;
		}
		if (seat.role !== "designer" && "build" in d && d.build) {
			row.routing = { status: "open", desk: "coordinator" };
			if (from !== d.build.coordinator)
				await transition(
					tx,
					id,
					{
						kind: "filed",
						to: "coordinator",
						text: await describeItem(tx, entry, { agent: true }),
					},
					now,
				);
		}
		return `Filed #${item}.`;
	}
	if (command.kind === "verdict") {
		if (
			seat.role !== "verifier" ||
			!seat.review ||
			seat.stamp !== stamp ||
			seat.verdict
		)
			throw new Refused("Not the active verifier turn.");
		const by = seat.review.by;
		const current = work.design.bindings.at(-1)?.document;
		if (by.kind === "merge" && current !== seat.review.document) {
			const reason = `Design changed from revision ${seat.review.document} to ${current}. Recheck this candidate. Previous evidence for the old design (${command.outcome}): ${command.text}`;
			seat.verdict = { outcome: "block", text: reason };
			seat.stamp = null;
			return reason;
		}
		await transition(tx, id, { kind: "authorize", ...seat.review }, now);
		const b = "build" in work.delivery && work.delivery.build;
		if (
			!b ||
			(by.kind !== "merge" && by.kind !== "verify" && by.kind !== "land")
		)
			throw Error("No build for verifier verdict.");
		const proof = await tx.appendEntry(ProofEntry, id, {
			data: {
				subject:
					by.kind === "merge"
						? `merge of ${mergeMembers(by).join(", ")}`
						: by.kind === "verify"
							? "full build"
							: "landing",
				outcome: command.outcome,
				verifier: from,
			},
		});
		b.proofs = [...(b.proofs ?? []), proof.id];
		seat.verdict = { outcome: command.outcome, text: command.text };
		seat.stamp = null;
		return;
	}
	if (command.kind === "judge") {
		if (
			seat.role !== "judge" ||
			work.delivery.at === "closed" ||
			!work.activeArenas[stamp] ||
			seat.judgement
		)
			throw new Refused("This judge no longer owns the arena.");
		const { base, scores, report } = command;
		const candidates = seat.candidates ?? [];
		const recorded = Object.fromEntries(
			scores.map(({ candidate, score }) => [candidate, score]),
		);
		if (
			!candidates.includes(base) ||
			scores.length !== candidates.length ||
			!candidates.every((c) => Object.hasOwn(recorded, c))
		)
			throw new Refused(
				"Score each candidate once and name one of them as the base.",
			);
		seat.judgement = { base, scores: recorded, report };
		return;
	}
	if (
		from !== id &&
		(!("build" in work.delivery) || work.delivery.build?.coordinator !== from)
	)
		throw new Refused("Not the active desk.");
	const current = seat.stamp;
	if (command.kind === "status") return buildStatus(work, now);
	if (command.kind === "arena")
		return transition(
			tx,
			id,
			{
				kind: "arena",
				lead: from === id ? "designer" : "coordinator",
				brief: arenaBrief(command),
				...(command.replace && { replace: true }),
				stamp,
			},
			now,
			current,
		);
	if (command.kind === "route") {
		const { item, action, note } = command;
		const lead = from === id ? "designer" : "coordinator";
		const allowed: readonly RouteAction[] = routeActions[lead];
		if (!allowed.includes(action))
			throw new Refused(
				`The ${lead} cannot use ${action}. Use ${allowed.join(", ")}.`,
			);
		const row = await itemAt(tx, item);
		if (row?.routing.status === "parked") {
			if (action !== "take" || work.design.bindings.length)
				throw new Refused(
					`Item #${item} is parked. A designer can take it before approval, or the owner can start it with send or through unpark.`,
				);
		} else if (row?.routing.status !== "open")
			throw new Refused(`Item #${item} is not open.`);
		const entry = await filing(tx, row);
		if (row.routing.status === "open") {
			const desk = row.routing.desk ?? "designer";
			if (desk !== lead || entry.data.from !== id)
				throw new Refused(
					`Item #${item} is with the ${desk} of ${await workRef(tx, entry.data.from)}.`,
				);
		}
		await transition(
			tx,
			id,
			{
				kind: "routed",
				designer: lead === "designer",
				item,
				action,
				note,
				text: await describeItem(tx, entry, { agent: true }),
				stamp,
			},
			now,
			current,
		);
		row.routing =
			action === "design"
				? { status: "open", desk: "designer" }
				: action === "park"
					? { status: "parked" }
					: action === "drop"
						? { status: "dropped" }
						: { status: "taken", work: id };
		row.notes.push({ by: id, action, note });
		return `Routed #${item} as ${action}.${action === "take" ? " The design needs owner review." : ""}`;
	}
	if (command.kind === "assign") {
		const task = await tx.appendEntry(TaskEntry, from, {
			data: { text: command.text },
		});
		return transition(
			tx,
			id,
			{
				kind: "assign",
				...(command.worker === undefined ? {} : { worker: command.worker }),
				task: task.id,
				stamp,
			},
			now,
			current,
		);
	}
	if (command.kind === "finish") {
		const report = await tx.appendEntry(ReportEntry, id, {
			data: { text: command.report },
		});
		return transition(
			tx,
			id,
			{ kind: "finish", report: report.id, stamp },
			now,
			current,
		);
	}
	if (command.kind !== "propose")
		return transition(tx, id, { ...command, stamp }, now, current);
	const { base, edits, challenge, resolution } = command;
	let text = command.document,
		details = command.details;
	if (base !== undefined) {
		if (text !== undefined)
			throw new Refused("Supply either document or base, not both.");
		const latest = revision(work.design);
		if (!latest || latest !== base)
			throw new Refused(
				"Stale design revision. Use `read_design` for the current revision.",
			);
		const previous = (await tx.entry(DocumentEntry, latest))!.data;
		text = previous.text;
		details ??= previous.details;
		for (const { before, after } of edits ?? []) {
			const start = text.indexOf(before);
			if (start < 0 || start !== text.lastIndexOf(before))
				throw new Refused(
					"Each edit must match exactly once. Use `read_design` for the current text.",
				);
			text = text.slice(0, start) + after + text.slice(start + before.length);
		}
	} else if (edits) throw new Refused("Edits need a base revision.");
	if (!text?.trim())
		throw new Refused("Supply a nonempty document or a base revision.");
	const read = new Set(
		work.guidance
			.filter((g) => g.role === "designer" && g.kind === "principle")
			.map((g) => g.name),
	);
	const unread = [...designPrinciples(text)].filter((name) => !read.has(name));
	if (unread.length)
		throw new Refused(
			`Unread principles: ${unread.map((name) => JSON.stringify(name)).join(", ")}. Read them with \`principle\` before proposing again.`,
		);
	if (resolution?.includes(figureMarker))
		throw new Refused("Use figure markers in the document or edits only.");
	const figures = await captureFigures(tx, from, command.figures ?? []);
	const proposal: Proposal = {
		text: placeFigures(text, figures),
		...(details !== undefined && { details }),
	};
	const route = work.design.route?.route;
	// Read prior decisions and any origin filing before the first transcript write.
	let review: (RenderedBasis & { name: string }) | undefined;
	let bindingText: string | undefined;
	if (!challenge) {
		if (route === "reference" || route === "decide") {
			bindingText = [
				await designChanges(
					tx,
					work.design.bindings.at(-1)?.document,
					proposal,
				),
				buildDocument(proposal),
			]
				.filter(Boolean)
				.join("\n\n");
		} else if (route === "question" || route === "precedent") {
			const name = (await conversationName(tx, id)) ?? "";
			review = {
				name,
				...(await composeReview(tx, id, work, name, proposal, {
					...(resolution && { resolution }),
				})),
			};
		}
	}
	const entry = await tx.appendEntry(DocumentEntry, id, { data: proposal });
	return transition(
		tx,
		id,
		{
			kind: "propose",
			document: entry.id,
			stamp,
			...(bindingText !== undefined && { text: bindingText }),
			...(challenge && { challenge }),
			...(resolution && { resolution }),
		},
		now,
		current,
		review,
	);
}
export async function transition(
	tx: Tx,
	id: WorkId,
	event: Event,
	now: number,
	stamp: number | null = null,
	preparedReview?: RenderedBasis & { name: string },
) {
	const doc = await tx.doc(WorkDoc, id);
	const before: Work = JSON.parse(JSON.stringify(doc));
	let running: ConversationId | null = null;
	if ("worker" in event && event.worker !== undefined) {
		const b = "build" in doc.delivery && doc.delivery.build;
		for (const label of event.kind === "merge"
			? mergeMembers(event)
			: [event.worker]) {
			const to =
				b && Object.hasOwn(b.workers, label) && b.workers[label]?.conversation;
			if (to && (await tx.doc(LiveDoc, to)).run) {
				running = to;
				break;
			}
		}
	}
	const result = step(before, event, {
		now,
		stamp,
		running,
		...(event.kind === "assign" && {
			maxWorkers: (await options.read(tx)).max_workers,
		}),
	});
	if ("refused" in result) throw new Refused(result.refused);
	if (result.work === before) return;
	const { work, actions } = result;
	// Tau can record an answer before Keel's continuation consumes asked.design.
	const replacing = before.asked.design;
	if (
		replacing &&
		!work.asked.design &&
		(event.kind === "propose" || event.kind === "routed") &&
		(await decision(tx, replacing))?.status !== "open"
	)
		throw new Refused(
			"The review is no longer open. Wait for the owner's answer to be processed.",
		);
	if (event.kind === "ground") await setConversationName(tx, id, event.name);
	work.name = preparedReview?.name ?? (await conversationName(tx, id)) ?? "";
	const place = background(id);

	// Park open items before rendering the hand-over basis.
	const items = actions.find((a) => a.do === "items");
	if (items) await settleItems(tx, id, items.outcome);

	// Render first because transcript reads cannot follow a table write.
	const effects = await Promise.all(
		actions.map(async (a) => {
			if (a.do === "tell") {
				const m = a.message;
				const answered =
					a.to === "designer" && m.kind === "answered" && m.key === "design"
						? await decision(tx, m.decision)
						: undefined;
				const tauReplyTo =
					answered?.status === "answered" &&
					answered.conversation === id &&
					answered.annotations.some(({ text }) => text.trim())
						? answered.id
						: undefined;
				return { ...a, text: await renderMessage(tx, id, work, a), tauReplyTo };
			}
			if (a.do === "ask") {
				const b = a.basis;
				const rendered =
					b.kind === "design"
						? (preparedReview ??
							(await composeReview(
								tx,
								id,
								before,
								work.name,
								(await tx.entry(DocumentEntry, b.proposal))!.data,
								b.reopened ? { reopened: true } : {},
							)))
						: await renderBasis(tx, id, work, b);
				return { ...a, ...rendered };
			}
			if (a.do === "take_parked") {
				const row = await itemAt(tx, a.item);
				return {
					...a,
					seed:
						row?.routing.status === "parked"
							? {
									row,
									text: await describeItem(tx, await filing(tx, row), {
										agent: true,
									}),
								}
							: null,
				};
			}
			return a;
		}),
	);
	const delivery = doc.delivery;
	if (
		delivery.at === "starting" &&
		delivery.step === "checks" &&
		(event.kind === "checks" || work.delivery.at === "closed")
	)
		await tx.signal(delivery.task, checksReady, "resume", true);
	Object.assign(doc, work);
	for (const a of effects)
		switch (a.do) {
			case "ask": {
				const basis = await tx.appendEntry(BasisEntry, id, {
					data: {
						text: a.text,
						...(a.basis.kind === "request_cancel" &&
							a.basis.resumeDesigner && { resumeDesigner: true }),
					},
				});
				const { id: asked } = await request(tx, {
					subject: `keel:${id}:${a.key}`,
					conversation: id,
					title: a.title,
					basis,
					choices: a.choices,
					then: answer,
					requestedAt: now,
					...(a.publication && { publication: a.publication }),
				});
				doc.asked[a.key] = asked;
				if (a.key === "design") {
					doc.lastReview = asked;
					if (doc.design.route?.route === "precedent")
						doc.designHead = { decision: asked, basis: basis.id };
				}
				break;
			}
			case "withdraw":
				await withdraw(tx, `keel:${id}:${a.key}`);
				break;
			case "stamp":
				(await tx.doc(SeatDoc, id)).stamp = a.stamp;
				await tx.appendEntry(InputEntry, id, { data: { stamp: a.stamp } });
				break;
			case "tell": {
				const b = "build" in doc.delivery && doc.delivery.build;
				const to =
					a.to === "designer"
						? id
						: a.to === "coordinator"
							? b && b.coordinator
							: a.to.conversation;
				if (!to) throw Error("Missing recipient");
				const supplemental =
					a.message.kind === "steer" ||
					a.message.kind === "worker_notice" ||
					a.message.kind === "arena_done" ||
					(a.message.kind === "filed" && a.message.to === "coordinator") ||
					a.message.kind === "routed" ||
					(a.to === "coordinator" &&
						(a.message.kind === "merge_result" ||
							(a.message.kind === "settled" &&
								a.message.about.role === "worker")));
				if (!supplemental) (await tx.doc(SeatDoc, to)).stamp = a.stamp;
				const key = inputKey(id, a.stamp);
				const input = {
					work: id,
					to,
					stamp:
						a.message.kind === "steer"
							? (await tx.doc(SeatDoc, to)).stamp!
							: a.stamp,
					...(a.message.kind === "steer" && { steer: true as const }),
					key,
					text: a.text,
					about: typeof a.to === "string" ? { role: a.to } : a.to,
					...(supplemental && { supplemental: true as const }),
					...(a.message.kind === "checks_needed" && {
						advisory: true as const,
					}),
					...(a.message.kind === "answered" && { failureContext: a.text }),
					...(a.tauReplyTo !== undefined && { tauReplyTo: a.tauReplyTo }),
				};
				await tx.createTask(message, input, place);
				break;
			}
			case "start":
				if (
					["start", "worker", "merge", "verify", "land"].includes(
						a.procedure.kind,
					)
				) {
					doc.procedures.push(
						await tx.createTask(
							buildTask,
							{ work: id, procedure: a.procedure },
							place,
						),
					);
				} else if (a.procedure.kind === "arena") {
					const config = await options.read(tx);
					const { brief } = a.procedure;
					if (brief.kind === "explore") {
						if (!config.explorer)
							throw new Refused("Configure explorer to run an explore arena.");
					} else {
						const seats = configuredSeats(brief.kind, config);
						if (!seats.length)
							throw new Refused(
								`Configure ${seatOptions(brief.kind).join(", ")} to run this kind.`,
							);
						if ("tasks" in brief && brief.tasks.length > seats.length)
							throw new Refused(
								`This arena has ${seats.length} configured seats. Give at most one task per seat.`,
							);
					}
					await tx.createTask(
						arena,
						{ by: a.procedure, root: doc.root, config },
						place,
					);
				} else if (a.procedure.kind === "challenge") {
					const config = await options.read(tx);
					if (!config.challenger)
						throw new Refused(
							"Configure challenger to request a private challenge.",
						);
					await tx.createTask(
						challenge,
						{ by: a.procedure, root: doc.root, config },
						place,
					);
				} else if (a.procedure.kind === "close")
					await tx.createTask(close, { work: id }, place);
				else throw Error(`Unsupported procedure: ${a.procedure.kind}`);
				break;
			case "stop":
				(await tx.doc(SeatDoc, a.conversation)).stamp = null;
				doc.procedures.push(
					await tx.createTask(stop, { conversation: a.conversation }, place),
				);
				break;
			case "emit":
				await emit(tx, KeelEvent, { conversation: id, at: now, text: a.text });
				break;
			case "save_design": {
				const item = await saveDesign(tx, id, a.decision);
				await emit(tx, KeelEvent, {
					conversation: id,
					at: now,
					text: `Design saved to backlog item #${item}. Ask a Keel designer to reopen it with unpark({item: ${item}}).`,
				});
				break;
			}
			case "take_parked":
				if (a.seed) {
					const next = await spawn(
						tx,
						work.root,
						{ item: a.item, kind: "parked" },
						a.seed.text,
						now,
					);
					a.seed.row.routing = { status: "taken", work: next };
					await emit(tx, KeelEvent, {
						conversation: id,
						at: now,
						text: `Owner started ${await workRef(tx, next)} for item ${a.item}.`,
					});
				}
				break;
			case "follow_up":
				await tx.createTask(
					followUp,
					{ work: id, decision: a.decision },
					place,
				);
				break;
			case "items":
				break;
		}
}
export async function claimStart(
	tx: Tx,
	id: WorkId,
	{
		run,
		task,
		missing,
		now,
	}: { run: number; task: TaskId; missing: string | null; now: number },
) {
	const { delivery, checksFile } = await tx.doc(WorkDoc, id);
	if (
		delivery.at !== "starting" ||
		delivery.run !== run ||
		delivery.step === "blocked"
	)
		return done;
	if (missing && checksFile === undefined) {
		await transition(
			tx,
			id,
			{ kind: "checks_needed", run, task, text: missing },
			now,
		);
		return {
			status: "sleeping",
			checkpoint: { phase: "run" },
			signals: [checksReady.key("resume")],
		} as const;
	}
	// Freeze the latest recorded file before any Git write, including on replay.
	await transition(
		tx,
		id,
		{ kind: "authorize", by: { kind: "start", run } },
		now,
	);
	return { file: checksFile ?? null };
}
export async function workIsOpen(tx: Tx, id: WorkId) {
	return (await tx.doc(WorkDoc, id)).delivery.at !== "closed";
}
export async function completeArena(
	tx: Tx,
	id: WorkId,
	n: number,
	result: ArenaResult,
	now: number,
) {
	const work = await tx.doc(WorkDoc, id);
	const active = work.activeArenas[n];
	if (
		work.delivery.at === "closed" ||
		active?.lead !== result.lead ||
		active.kind !== result.brief.kind
	)
		return;
	const entry = await tx.appendEntry(ArenaEntry, id, { data: result });
	await transition(
		tx,
		id,
		{ kind: "arena_done", n, entry: entry.id, result },
		now,
	);
}
export const startFromReference: StartFromReference = async (
	tx,
	{ reference, prompt },
) => {
	const item = itemNumber(reference.key);
	if (item === undefined || reference.workflow !== "keel")
		return { kind: "refused", message: "Invalid Keel filing reference." };
	const row = await itemAt(tx, item);
	if (!row || itemKey(item, row) !== reference.key)
		return {
			kind: "refused",
			message: `The filing reference for item ${item} is missing or stale.`,
		};
	if (row.routing.status !== "parked")
		return {
			kind: "refused",
			message: `Item ${item} is ${row.routing.status}, not parked.`,
		};
	const entry = await tx.entry(ItemEntry, row.entry);
	if (!entry || entry.data.item !== item)
		return {
			kind: "refused",
			message: `The filing for item ${item} is unavailable.`,
		};
	const text = await describeItem(tx, entry, { agent: true });
	return {
		kind: "ready",
		prompt:
			backlogInput({ item: text }) +
			(prompt === undefined ? "" : `\nRequested context\n${prompt}`),
		async claim(tx, { conversation, cwd, at }) {
			const row = await itemAt(tx, item);
			if (
				!row ||
				row.routing.status !== "parked" ||
				itemKey(item, row) !== reference.key
			)
				throw new Refused(`Item ${item} is no longer available to claim.`);
			const id = conversation as WorkId;
			await adopt(tx, id, cwd, at);
			(await tx.doc(WorkDoc, id)).origin = { item, kind: "parked" };
			row.routing = { status: "taken", work: id };
			await emit(tx, KeelEvent, {
				conversation,
				at,
				text: `Claimed parked item ${item} for #${id} (filing entry ${entry.id} in #${entry.conversationId}).`,
			});
		},
	};
};

export async function spawn(
	tx: Tx,
	cwd: string,
	origin: Origin,
	text: string,
	now: number,
) {
	const id = (await role(
		tx,
		{ ...(await designerSettings(tx)), cwd },
		{ kind: "ownerless" },
	)) as WorkId;
	await adopt(tx, id, cwd, now);
	(await tx.doc(WorkDoc, id)).origin = origin;
	await transition(
		tx,
		id,
		{
			kind: "filed",
			to: "designer",
			text: backlogInput({ item: text }),
		},
		now,
	);
	return id;
}
export async function recordGuidance(
	tx: Tx,
	from: ConversationId,
	kind: GuidanceKind,
	name: string,
) {
	const { role, work } = await tx.doc(SeatDoc, from);
	if (!role || !work) return;
	const { guidance } = await tx.doc(WorkDoc, work);
	if (
		!guidance.some((g) => g.role === role && g.kind === kind && g.name === name)
	)
		guidance.push({ role, kind, name });
}
export async function adopt(tx: Tx, id: WorkId, cwd: string, now: number) {
	const doc = await tx.doc(WorkDoc, id);
	if (!doc.root) doc.designHead = null;
	doc.root = cwd;
	doc.started = now;
	Object.assign(await tx.doc(SeatDoc, id), {
		work: id,
		role: "designer",
		stamp: 0,
	});
}
