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
import { options } from "./options.ts";
import {
	BasisEntry,
	DocumentEntry,
	InputEntry,
	KeelEvent,
	SeatDoc,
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
	| Exclude<Unstamped<Event>, { kind: "propose" }>
	| { kind: "propose"; text: string };
export async function publish(
	tx: Tx,
	id: WorkId,
	from: ConversationId,
	command: Command,
	stamp: number,
	now: number,
) {
	const work = await tx.doc(WorkDoc, id);
	if (
		from !== id &&
		(!("build" in work.delivery) || work.delivery.build?.coordinator !== from)
	)
		throw new Refused("Not the active desk.");
	const current = (await tx.doc(SeatDoc, from)).stamp;
	if (command.kind !== "propose")
		return transition(tx, id, { ...command, stamp }, now, current);
	// Read the prior basis before the first transcript write.
	const basis = await reviewText(tx, work, command.text, null);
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
	const apply = (e: Event) => transition(tx, id, e, now);
	// Render first because transcript reads cannot follow a table write.
	const effects = await Promise.all(
		actions.map(async (a) => {
			if (a.do === "tell")
				return {
					...a,
					text: await renderMessage(
						tx,
						doc,
						a.message.kind === "continue" && event.kind === "answered"
							? event
							: a.message,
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
			case "slot":
				if (a.op === "join" && a.use === "init-trunk")
					await apply({ kind: "slot_granted", run: a.run, use: a.use });
				else if (a.op !== "leave") throw Error("Landing is not installed.");
				break;
			case "start":
				if (a.procedure.kind === "start")
					await apply({
						kind: "blocked",
						procedure: a.procedure,
						reason: "Build start is not installed.",
					});
				else if (a.procedure.kind !== "close")
					throw Error(`Unsupported procedure: ${a.procedure.kind}`);
				break;
			case "stop":
				await tx.createTask(stop, { conversation: a.conversation }, place);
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
			case "items":
				break;
			default:
				throw Error(`Unsupported work action: ${a.do}`);
		}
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
