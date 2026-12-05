import type { Context } from "@earendil-works/chord/context";
import {
	type ConversationId,
	defineDoc,
	type Harness,
	type Tx,
} from "@earendil-works/pi-durable";
import { eventLog } from "./events.js";

export const NameDoc = defineDoc<{ text?: string }>({
	kind: "tau.name",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({}),
	checkpointWhen: () => true,
});

const limit = 80;

export function fitName(text: string): string {
	const clean = text
		.replace(/\p{Cs}/gu, "\uFFFD")
		.replace(/[\s\p{Cc}]+/gu, " ")
		.trim();
	const scalars = [...clean];
	return scalars.length > limit
		? `${scalars.slice(0, limit - 1).join("")}…`
		: clean;
}

async function assertNameable(tx: Tx, id: ConversationId) {
	if (id === (await eventLog(tx)))
		throw new TypeError("The event log cannot have a name.");
}

export async function setConversationName(
	tx: Tx,
	id: ConversationId,
	text: string,
): Promise<void> {
	await assertNameable(tx, id);
	const fitted = fitName(text);
	if (!fitted) return;
	const doc = await tx.doc(NameDoc, id);
	doc.text ??= fitted;
}

export async function renameConversation(
	tx: Tx,
	id: ConversationId,
	text: string,
): Promise<boolean> {
	const trimmed = text.trim();
	if (
		!trimmed ||
		/[\p{Cc}\p{Cs}\u2028\u2029]/u.test(text) ||
		[...trimmed].length > limit
	)
		return false;
	await assertNameable(tx, id);
	(await tx.doc(NameDoc, id)).text = trimmed;
	return true;
}

type Reader = Pick<Harness, "snapshot">;
export function conversationName(
	reader: Reader,
	id: ConversationId,
	context: Context,
): Promise<string | undefined>;
export function conversationName(
	tx: Tx,
	id: ConversationId,
): Promise<string | undefined>;
export async function conversationName(
	...args: [Reader, ConversationId, Context] | [Tx, ConversationId]
): Promise<string | undefined> {
	if (args.length === 2) return (await args[0].doc(NameDoc, args[1])).text;
	const [reader, id, context] = args;
	return (await reader.snapshot(NameDoc, id, context))?.text;
}
