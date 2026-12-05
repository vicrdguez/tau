import {
	conversationName,
	emit,
	request,
	setConversationName,
	withdraw,
} from "tau";
import type { ConversationId, Tx } from "tau/durable";
import { answer, message, stop, watch } from "./agent.ts";
import { type Event, step } from "./machine.ts";
import { renderBasis, renderMessage, reviewText } from "./messages.ts";
import { options, seatOptions } from "./options.ts";
import { arena, challenge } from "./procedures/arena.ts";
import { buildTask } from "./procedures/build.ts";
import { close, followUp } from "./procedures/close.ts";
import { moveSlot } from "./slot.ts";
import {
	ArenaEntry,
	type ArenaResult,
	BasisEntry,
	DocumentEntry,
	InputEntry,
	KeelEvent,
	ProofEntry,
	SeatDoc,
	TaskEntry,
	WorkDoc,
	type WorkId,
} from "./work.ts";

export class Refused extends Error {}
export const background = (conversationId: WorkId) =>
	({
		ownership: { kind: "conversation" },
		conversationId,
		background: true,
	}) as const;
type Unstamped<T> = T extends { stamp: number } ? Omit<T, "stamp"> : never;
export type Command =
	| Exclude<Unstamped<Event>, { kind: "propose" | "assign" }>
	| { kind: "assign"; text: string; worker?: string }
	| { kind: "verdict"; outcome: "pass" | "block"; text: string }
	| { kind: "propose"; text: string }
	| {
			kind: "judge";
			base: string;
			scores: { candidate: string; score: number }[];
			report: string;
	  };
export async function publish(
	tx: Tx,
	id: WorkId,
	from: ConversationId,
	command: Command,
	stamp: number,
	now: number,
) {
	const work = await tx.doc(WorkDoc, id);
	const seat = await tx.doc(SeatDoc, from);
	if (command.kind === "verdict") {
		if (
			seat.role !== "verifier" ||
			!seat.review ||
			seat.stamp !== stamp ||
			seat.verdict
		)
			throw new Refused("Not the active verifier turn.");
		await transition(tx, id, { kind: "authorize", ...seat.review }, now);
		seat.verdict = { outcome: command.outcome, text: command.text };
		seat.stamp = null;
		return;
	}
	if (command.kind === "judge") {
		const { arena } = work.design;
		if (
			seat.role !== "judge" ||
			work.delivery.at === "closed" ||
			!arena?.running ||
			arena.n !== stamp ||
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
	if (command.kind === "assign") {
		const b = work.delivery.at === "build" && work.delivery.build;
		if (!b) throw new Refused("No build.");
		const label = command.worker ?? `w${Object.keys(b.workers).length + 1}`;
		const task = await tx.appendEntry(TaskEntry, from, {
			data: { worker: label, text: command.text },
		});
		return transition(
			tx,
			id,
			{
				kind: "assign",
				task: task.id,
				...(command.worker && { worker: command.worker }),
				stamp,
			},
			now,
			current,
			command.text,
		);
	}
	if (command.kind !== "propose")
		return transition(tx, id, { ...command, stamp }, now, current);
	// Read the prior basis before the first transcript write.
	const basis =
		work.design.route?.route === "reference"
			? command.text
			: await reviewText(tx, work, command.text, null);
	const entry = await tx.appendEntry(DocumentEntry, id, {
		data: { text: command.text },
	});
	return transition(
		tx,
		id,
		{ kind: "propose", document: entry.id, stamp },
		now,
		current,
		basis,
	);
}
export async function transition(
	tx: Tx,
	id: WorkId,
	event: Event,
	now: number,
	stamp: number | null = null,
	prepared?: string,
) {
	const doc = await tx.doc(WorkDoc, id);
	const before = JSON.parse(JSON.stringify(doc));
	const result = step(before, event, {
		now,
		stamp,
		maxWorkers:
			event.kind === "assign" ? (await options.read(tx)).max_workers : 0,
	});
	if ("refused" in result) throw new Refused(result.refused);
	if (result.work === before) return;
	if (result.work.delivery.at === "closed")
		(await tx.doc(SeatDoc, id)).stamp = null;
	const { work, actions } = result;
	if (event.kind === "ground")
		work.name = (await conversationName(tx, id)) ?? work.name;
	const place = background(id);

	// Render first because transcript reads cannot follow a table write.
	const effects = await Promise.all(
		actions.map(async (a) => {
			if (a.do === "tell")
				return {
					...a,
					text: await renderMessage(
						tx,
						a.message.kind === "answered" || a.message.kind === "continue"
							? doc
							: work,
						a.message.kind === "continue" && event.kind === "answered"
							? event
							: a.message,
						prepared,
					),
				};
			if (a.do === "ask")
				return {
					...a,
					...(await renderBasis(tx, work, a.basis, prepared)),
				};
			return a;
		}),
	);
	Object.assign(doc, work);
	const b = "build" in doc.delivery && doc.delivery.build;
	if (b && (event.kind === "merged" || event.kind === "verified")) {
		const text =
			event.kind === "merged"
				? `Merge ${before.delivery.build.merging.worker}: ${JSON.stringify(event.result)}`
				: `Full verification at ${b.head}: ${event.outcome}. ${event.text}`;
		const proof = await tx.appendEntry(ProofEntry, id, { data: { text } });
		b.proofs ??= [];
		b.proofs.push(proof.id);
	}
	for (const a of effects)
		switch (a.do) {
			case "ask": {
				const basis = await tx.appendEntry(BasisEntry, id, {
					data: { text: a.text },
				});
				doc.asked[a.key] = (
					await request(tx, {
						subject: `keel:${id}:${a.key}`,
						conversation: id,
						title: a.title,
						basis,
						choices: a.choices,
						then: answer,
						requestedAt: now,
					})
				).id;
				break;
			}
			case "withdraw":
				await withdraw(tx, `keel:${id}:${a.key}`);
				break;
			case "stamp":
				(await tx.doc(SeatDoc, id)).stamp = a.stamp;
				await tx.appendEntry(InputEntry, id, { data: { stamp: a.stamp } });
				break;
			case "name":
				await setConversationName(tx, id, a.text);
				break;
			case "tell": {
				const b = "build" in doc.delivery && doc.delivery.build;
				const to =
					a.to === "designer"
						? id
						: b &&
							(a.to === "coordinator"
								? b.coordinator
								: b.workers[a.to.worker]?.conversation);
				if (!to) throw Error("Missing recipient");
				const seat = await tx.doc(SeatDoc, to);
				seat.stamp = a.stamp;
				const key = `keel:${id}:input:${a.stamp}`;
				const input = {
					work: id,
					to,
					stamp: a.stamp,
					key,
					text: a.text,
					about: a.about,
				};
				const delivery = await tx.createTask(message, input, place);
				await tx.createTask(watch, { ...input, delivery }, place);
				break;
			}
			case "slot": {
				const next = await moveSlot(tx, id, a);
				if (next)
					await transition(
						tx,
						next.work,
						{ kind: "slot_granted", use: next.use, run: next.run },
						now,
					);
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
					if (
						seatOptions.filter((key) => config[key]).length < 2 ||
						!config.judge ||
						!config.challenger
					)
						throw new Refused(
							"Configure at least two of seat_1, seat_2, seat_3, plus judge and challenger.",
						);
					await tx.createTask(
						arena,
						{ by: a.procedure, root: doc.root, config },
						place,
					);
				} else if (a.procedure.kind === "challenge")
					await tx.createTask(
						challenge,
						{ by: a.procedure, root: doc.root },
						place,
					);
				else if (a.procedure.kind === "close")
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
			case "take_parked":
				await emit(tx, KeelEvent, {
					conversation: id,
					at: now,
					text: `Owner authorized item ${a.item} (${a.decision}). Backlog intake is not installed.`,
				});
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
export async function completeArena(
	tx: Tx,
	id: WorkId,
	n: number,
	result: ArenaResult,
	now: number,
) {
	const work = await tx.doc(WorkDoc, id);
	const arena = work.design.arena;
	if (work.delivery.at === "closed" || arena?.n !== n || !arena.running)
		return false;
	const entry = await tx.appendEntry(ArenaEntry, id, { data: result });
	await transition(
		tx,
		id,
		{ kind: "arena_done", n, entry: entry.id, result },
		now,
	);
	return true;
}
export async function adopt(tx: Tx, id: WorkId, cwd: string, now: number) {
	const doc = await tx.doc(WorkDoc, id);
	doc.root = cwd;
	doc.started = now;
	Object.assign(await tx.doc(SeatDoc, id), {
		work: id,
		role: "designer",
		stamp: 0,
	});
}
