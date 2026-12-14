import { isDeepStrictEqual } from "node:util";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
	defineDoc,
	defineDocFamily,
	type EntryId,
	type Task,
	type TaskId,
	type Tx,
	type TypedEntry,
	type WatchHandle,
} from "@earendil-works/pi-durable";
import { InvalidSnapshot, MAX_SNAPSHOT_BYTES } from "../attachments.js";
import type { Store } from "./host.js";
import { readProjectSnapshot } from "./project-snapshots.js";
import type {
	Annotation,
	AnsweredDecision,
	AnswerInput,
	AnswerRefusal,
	AnswerResult,
	Decision,
	DecisionId,
	DecisionPublication,
	DeviceId,
	OpenDecisions,
} from "./types.js";

export type DecisionInput<C extends string> = {
	decision: DecisionId;
	choice: C;
};
export type RequestDraft<
	C extends string,
	S extends { phase: string },
	R,
	H extends object,
> = {
	subject: string;
	title: string;
	basis: TypedEntry<{ text: string }>;
	choices: readonly [C, ...C[]];
	conversation: Decision["conversation"];
	then: Task<DecisionInput<NoInfer<C>>, S, R, H>;
	requestedAt: number;
	annotationImages?: true;
	publication?: DecisionPublication;
};

// The stored form of Decision. pi's JSON arrays are mutable, so the public readonly arrays are copied at this seam.
type Common = Omit<Decision, "status" | "choices"> & {
	choices: [string, ...string[]];
};
type Stored = Common &
	(
		| { status: "open" }
		| {
				status: "answered";
				choice: string;
				annotations: Annotation[];
				by: DeviceId;
				at: number;
				continuation: TaskId;
		  }
		| { status: "superseded" }
		| { status: "withdrawn" }
	);
type StoredAnswer = Extract<Stored, { status: "answered" }>;

const loneSurrogate = /\p{Surrogate}/u;
const malformedIdentity = (value: string) =>
	value.includes("\0") || loneSurrogate.test(value);
const decisionIdPattern = /^(.+)#([1-9][0-9]*)$/;
const always = () => true;
const Decisions = defineDocFamily<
	{ record?: Stored; publication?: DecisionPublication },
	null
>({
	kind: "tau.decision",
	version: 1,
	scope: "session",
	family: true,
	initial: () => ({}),
	checkpointWhen: always,
});
const Open = defineDoc<OpenDecisions>({
	kind: "tau.decision.open",
	version: 1,
	scope: "session",
	initial: () => ({}),
	checkpointWhen: always,
});
/** The last number used for each subject. It also tells which IDs exist without creating a family member. */
const Next = defineDoc<Record<string, number>>({
	kind: "tau.decision.next",
	version: 1,
	scope: "session",
	initial: () => ({}),
	checkpointWhen: always,
});

/** Creates the documents in the store's first commit, so a later read never writes. */
export async function createDecisionDocs(tx: Tx): Promise<void> {
	await tx.doc(Open);
	await tx.doc(Next);
}

/**
 * Documents only. See `request` in docs/primitives.md:
 * | The subject has no open decision. | Opens one. |
 * | An open decision, and every field of the draft but requestedAt is equal. | Returns it. Writes nothing. |
 * | An open decision, and any other field differs. | Marks it superseded. Opens a new one. |
 */
export async function request<
	const C extends string,
	S extends { phase: string },
	R,
	H extends object,
>(tx: Tx, draft: RequestDraft<C, S, R, H>): Promise<Decision<C>> {
	if (draft.subject === "")
		throw new TypeError("A decision subject must not be empty.");
	if (malformedIdentity(draft.subject))
		throw new TypeError(
			"A decision subject must not contain NUL or lone surrogates.",
		);
	const publication =
		draft.publication === undefined
			? undefined
			: await validatePublication(tx, draft.publication, draft.basis);
	const open = await tx.doc(Open);
	const slot = own(open, draft.subject);
	const current = slot && (await tx.doc(Decisions, slot.id, null));
	const opened = (
		id: DecisionId,
		requestedAt: number,
	): Extract<Decision<C>, { status: "open" }> => ({
		id,
		subject: draft.subject,
		title: draft.title,
		basis: draft.basis.id,
		choices: copy(draft.choices),
		...(draft.annotationImages && { annotationImages: true }),
		conversation: draft.conversation,
		then: { task: draft.then.definition.name },
		requestedAt,
		status: "open",
	});
	if (current?.record?.status === "open") {
		const { record } = current;
		if (
			record.title === draft.title &&
			record.annotationImages === draft.annotationImages &&
			record.basis === draft.basis.id &&
			record.conversation === draft.conversation &&
			record.then.task === draft.then.definition.name &&
			same(record.choices, draft.choices) &&
			(publication === undefined
				? current.publication === undefined
				: isDeepStrictEqual(publication, parsePublication(current.publication)))
		)
			return opened(record.id, record.requestedAt);
		current.record = { ...common(record), status: "superseded" };
	}
	const next = await tx.doc(Next);
	const n = (own(next, draft.subject) ?? 0) + 1;
	next[draft.subject] = n;
	const decision = opened(`${draft.subject}#${n}`, draft.requestedAt);
	const created = await tx.doc(Decisions, decision.id, null);
	created.record = { ...decision, choices: copy(decision.choices) };
	if (publication !== undefined) created.publication = publication;
	open[draft.subject] = {
		id: decision.id,
		title: decision.title,
		requestedAt: decision.requestedAt,
		conversation: decision.conversation,
	};
	return decision;
}

/** Documents only. Marks the subject's open decision withdrawn and clears its slot. */
export async function withdraw(tx: Tx, subject: string): Promise<void> {
	const open = await tx.doc(Open);
	const slot = own(open, subject);
	if (slot === undefined) return;
	const member = await tx.doc(Decisions, slot.id, null);
	if (member.record)
		member.record = { ...common(member.record), status: "withdrawn" };
	delete open[subject];
}

/** A document read. An ID that was never requested gives undefined and writes nothing. */
export async function decision(
	tx: Tx,
	id: DecisionId,
): Promise<Decision | undefined> {
	const record = (await member(tx, id))?.record;
	return record && toDecision(record);
}

/** Host detail: take the decision, exact basis text and optional evidence in one commit. */
export async function decisionDetail(tx: Tx, id: string) {
	const found = await member(tx, id);
	if (found?.record === undefined) return undefined;
	const { record } = found;
	const text = basisText((await tx.entry(record.basis))?.data);
	const publication = publicationOnBasis(found.publication, record.basis, text);
	return {
		decision: toDecision(record),
		text,
		...(publication && { publication }),
	};
}

/**
 * The only writer of answers. One commit: table reads, then at most one table write. The `answer` table of
 * docs/primitives.md, row by row. A storage failure rejects instead, and its outcome is unknown.
 */
export function answer(
	store: Store,
	id: DecisionId,
	input: AnswerInput,
	device: DeviceId,
	context: Context,
): Promise<AnswerResult> {
	const now = store.options.now ?? Date.now;
	return store.harness.commit(async (tx): Promise<AnswerResult> => {
		const found = await member(tx, id);
		const record = found?.record;
		if (found === undefined || record === undefined)
			return refused({
				code: "unknown_decision",
				message: `No decision has the ID ${id}.`,
			});
		const message = (text: string) => `Decision ${id} ${text}`;
		const notLoaded = refused({
			code: "extension_not_loaded",
			message: message(
				`needs task ${record.then.task}, which no installed extension provides.`,
			),
		});
		const start = (choice: string) => {
			// The registry erases task types. request() checked this task against the choices when it stored the name.
			const task = store.options.registry.snapshot().task(record.then.task) as
				| Task<DecisionInput<string>, { phase: string }, unknown, object>
				| undefined;
			return (
				task &&
				tx.createTask(
					task,
					{ decision: id, choice },
					{
						ownership: { kind: "conversation" },
						conversationId: record.conversation,
						background: true,
					},
				)
			);
		};
		switch (record.status) {
			case "superseded":
			case "withdrawn": {
				const slot = own(await tx.doc(Open), record.subject);
				const open = slot && (await member(tx, slot.id))?.record;
				return refused({
					code: "not_open",
					message: message(`was ${record.status}.`),
					...(open && { open: toDecision(open) }),
				});
			}
			case "answered": {
				if (
					input.basis !== record.basis ||
					input.choice !== record.choice ||
					!sameAnnotations(input.annotations, record.annotations)
				)
					return refused({
						code: "conflict",
						message: message("was answered with other fields."),
						decision: toAnswered(record),
					});
				const old = await tx.task(record.continuation);
				if (
					old?.state.status !== "terminal" ||
					old.state.outcome.status !== "faulted"
				)
					return {
						kind: "answered",
						decision: toAnswered(record),
						repeated: true,
					};
				const replacement = await start(record.choice);
				if (replacement === undefined) return notLoaded;
				record.continuation = replacement;
				return {
					kind: "answered",
					decision: toAnswered(record),
					repeated: true,
				};
			}
			case "open": {
				if (input.basis !== record.basis)
					return refused({
						code: "stale_basis",
						message: message("asks about another basis."),
					});
				if (!record.choices.includes(input.choice))
					return refused({
						code: "unknown_choice",
						message: message(`does not offer ${input.choice}.`),
					});
				if (input.annotations.some((annotation) => annotation.range)) {
					const text = basisText((await tx.entry(record.basis))?.data);
					if (
						!input.annotations.every(({ range }) => !range || fits(range, text))
					)
						return refused({
							code: "bad_annotation",
							message: message("has a range outside its basis text."),
						});
				}
				const images = input.annotations.flatMap((a) => a.attachments ?? []);
				if (images.length) {
					if (!record.annotationImages || images.length > 128)
						return refused({
							code: "bad_annotation",
							message: message("does not accept these annotation images."),
						});
					let bytes = 0;
					for (const ref of images) {
						if (!ref.id.endsWith(".png"))
							return refused({
								code: "bad_annotation",
								message: message("only accepts PNG annotation images."),
							});
						try {
							bytes += (await readProjectSnapshot(tx, ref.id)).bytes.length;
						} catch (error) {
							if (
								!(error instanceof InvalidSnapshot) &&
								(error as NodeJS.ErrnoException).code !== "ENOENT"
							)
								throw error;
							return refused({
								code: "bad_annotation",
								message: message("references an unknown project image."),
							});
						}
						if (bytes > MAX_SNAPSHOT_BYTES)
							return refused({
								code: "bad_annotation",
								message: message("exceeds the annotation image byte limit."),
							});
					}
				}
				const continuation = await start(input.choice);
				if (continuation === undefined) return notLoaded;
				const answered: StoredAnswer = {
					...common(record),
					status: "answered",
					choice: input.choice,
					annotations: input.annotations.map(copyAnnotation),
					by: device,
					at: now(),
					continuation,
				};
				found.record = answered;
				delete (await tx.doc(Open))[record.subject];
				return {
					kind: "answered",
					decision: toAnswered(answered),
					repeated: false,
				};
			}
		}
	}, context);
}

export async function readOpenDecisions(store: Store, context: Context) {
	return Object.values((await store.harness.snapshot(Open, context)) ?? {});
}

export async function watchOpen(
	store: Store,
	context: Context,
): Promise<WatchHandle<OpenDecisions>> {
	const watch = await store.harness.watchDoc(Open, context);
	if (watch === undefined)
		throw new Error("This store has no open list. Open it with openStore.");
	return watch;
}

async function member(tx: Tx, id: string) {
	if (malformedIdentity(id)) return undefined;
	const match = decisionIdPattern.exec(id);
	if (!match?.[1] || !match[2]) return undefined;
	const last = own(await tx.doc(Next), match[1]) ?? 0;
	if (Number(match[2]) > last) return undefined;
	return tx.doc(Decisions, id, null);
}

function own<T>(record: Record<string, T>, key: string): T | undefined {
	return Object.hasOwn(record, key) ? record[key] : undefined;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const positiveId = (value: unknown): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value > 0;

function parsePublication(value: unknown): DecisionPublication | undefined {
	if (!isObject(value)) return undefined;
	const document = own(value, "document");
	const number = own(value, "number");
	const body = own(value, "body");
	const previous = own(value, "previous");
	if (
		typeof document !== "string" ||
		!document.trim() ||
		!positiveId(number) ||
		!isObject(body)
	)
		return undefined;
	const start = own(body, "start");
	const end = own(body, "end");
	if (
		typeof start !== "number" ||
		!Number.isSafeInteger(start) ||
		start < 0 ||
		!positiveId(end) ||
		start >= end
	)
		return undefined;
	const span = { start: start === 0 ? 0 : start, end };
	if (previous === null) return { document, number, body: span, previous };
	if (!isObject(previous)) return undefined;
	const decision = own(previous, "decision");
	const basis = own(previous, "basis");
	if (
		typeof decision !== "string" ||
		malformedIdentity(decision) ||
		!positiveId(basis)
	)
		return undefined;
	const match = decisionIdPattern.exec(decision);
	if (match?.[0] !== decision || !positiveId(Number(match[2])))
		return undefined;
	return {
		document,
		number,
		body: span,
		previous: { decision: decision as DecisionId, basis: basis as EntryId },
	};
}

function publicationOnBasis(value: unknown, basis: EntryId, text: string) {
	const publication = parsePublication(value);
	if (
		publication === undefined ||
		!positiveId(basis) ||
		publication.body.end > text.length ||
		loneSurrogate.test(text)
	)
		return undefined;
	// In well-formed text, a low surrogate starts only in the middle of a pair.
	const splitsPair = (at: number) => {
		const unit = text.charCodeAt(at);
		return unit >= 0xdc00 && unit <= 0xdfff;
	};
	return splitsPair(publication.body.start) || splitsPair(publication.body.end)
		? undefined
		: publication;
}

async function validatePublication(
	tx: Tx,
	value: DecisionPublication,
	basis: TypedEntry<{ text: string }>,
) {
	const publication = publicationOnBasis(
		value,
		basis.id,
		basisText(basis.data),
	);
	if (publication === undefined)
		throw new TypeError(
			"Decision publication does not fit its basis text or has invalid fields.",
		);
	const previous = publication.previous;
	if (previous === null) return publication;
	// request can follow appendEntry in the same commit. Only consult documents here.
	const prior = await member(tx, previous.decision);
	if (
		prior?.record?.id !== previous.decision ||
		prior.record.basis !== previous.basis
	)
		throw new TypeError(
			"Decision publication predecessor does not match a local decision and basis.",
		);
	const evidence = parsePublication(prior.publication);
	if (
		evidence &&
		(evidence.document !== publication.document ||
			evidence.number >= publication.number)
	)
		throw new TypeError(
			"Decision publication predecessor must be an earlier publication of the same document.",
		);
	return publication;
}

function refused(refusal: AnswerRefusal): AnswerResult {
	return { kind: "refused", refusal };
}

function copy<T>(list: readonly [T, ...T[]]): [T, ...T[]] {
	return [list[0], ...list.slice(1)];
}

function same(a: readonly string[], b: readonly string[]) {
	return a.length === b.length && a.every((value, index) => value === b[index]);
}

function copyAnnotation({ text, range, attachments }: Annotation): Annotation {
	return {
		text,
		...(range && { range: { ...range } }),
		...(attachments && {
			attachments: attachments.map(({ id, name }) => ({ id, name })),
		}),
	};
}

function sameAnnotations(a: readonly Annotation[], b: readonly Annotation[]) {
	return (
		a.length === b.length &&
		a.every((annotation, index) => {
			const other = b[index];
			return (
				annotation.text === other?.text &&
				annotation.range?.start === other.range?.start &&
				annotation.range?.end === other.range?.end &&
				(annotation.attachments?.length ?? 0) ===
					(other.attachments?.length ?? 0) &&
				(annotation.attachments ?? []).every(
					({ id, name }, i) =>
						id === other.attachments?.[i]?.id &&
						name === other.attachments[i]?.name,
				)
			);
		})
	);
}

function basisText(data: JsonValue | undefined): string {
	return typeof data === "object" &&
		data !== null &&
		!Array.isArray(data) &&
		typeof data.text === "string"
		? data.text
		: "";
}

/** As `text.slice(start, end)` counts, in UTF-16 code units. */
function fits(range: { start: number; end: number }, text: string) {
	return (
		Number.isInteger(range.start) &&
		Number.isInteger(range.end) &&
		range.start >= 0 &&
		range.start <= range.end &&
		range.end <= text.length
	);
}

function common(record: Stored): Common {
	return {
		id: record.id,
		subject: record.subject,
		title: record.title,
		basis: record.basis,
		choices: copy(record.choices),
		...(record.annotationImages && { annotationImages: true }),
		conversation: record.conversation,
		then: { task: record.then.task },
		requestedAt: record.requestedAt,
	};
}

function toAnswered(record: StoredAnswer): AnsweredDecision {
	return {
		...common(record),
		status: "answered",
		choice: record.choice,
		annotations: record.annotations.map(copyAnnotation),
		by: record.by,
		at: record.at,
		continuation: record.continuation,
	};
}

function toDecision(record: Stored): Decision {
	return record.status === "answered"
		? toAnswered(record)
		: { ...common(record), status: record.status };
}
