import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	type AssistantMessage,
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxToolCall,
	type UserMessage,
} from "@earendil-works/pi-ai";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { extensionSource } from "./extensions.ts";
import { decision, type Journey, journey, until } from "./journey.ts";

type Address = { project: string; conversation: number };
type Ref = { project: string; workflow: string; key: string };
type Detail = { text: string; ref?: Ref };
const project = "books";
const workflow = "keel";
const call = fauxToolCall;
const round = (...calls: ReturnType<typeof call>[]) =>
	fauxAssistantMessage(calls, { stopReason: "toolUse" });
const ground = (name: string) =>
	round(call("ground", { name, playbook: "feature", route: "precedent" }));
const propose = (document: string) => round(call("propose", { document }));
const detail = (item: number) =>
	call("workflow_records", {
		query: { kind: "detail", project, workflow, key: String(item) },
	});
const send = (from: Ref, prompt?: string) =>
	call("send", { from, ...(prompt === undefined ? {} : { prompt }) });

function script(
	j: Journey,
	next: (
		user: UserMessage["content"] | undefined,
	) => AssistantMessage | undefined | Promise<AssistantMessage | undefined>,
) {
	const respond: FauxResponseFactory = async ({ messages }) => {
		j.faux.appendResponses([respond]);
		// The real designer can name a conversation in parallel with its tool rounds.
		if (
			messages.some(
				(m) =>
					m.role === "system" &&
					typeof m.content === "string" &&
					m.content.startsWith("Name the work described"),
			)
		)
			return fauxAssistantMessage("Index work");
		return (
			(await next(messages.findLast((m) => m.role === "user")?.content)) ??
			fauxAssistantMessage("Unexpected model round")
		);
	};
	j.faux.setResponses([respond]);
}

const messages = (entries: EntryRecord[]) =>
	entries.flatMap((e) => e.model ?? []);
const userText = (entries: EntryRecord[]) =>
	messages(entries)
		.filter((m) => m.role === "user")
		.map((m) => m.content);
const replies = (entries: EntryRecord[], tool: string) =>
	messages(entries).flatMap((m) =>
		m.role === "toolResult" && m.toolName === tool
			? [
					{
						error: !!m.isError,
						text: m.content
							.flatMap((part) => (part.type === "text" ? [part.text] : []))
							.join(""),
						id: m.toolCallId,
					},
				]
			: [],
	);
type Reply = ReturnType<typeof replies>[number];
function accepted(reply: Reply | undefined) {
	assert.ok(reply, "missing tool reply");
	assert.equal(reply.error, false, reply.text);
	return JSON.parse(reply.text);
}
function refused(reply: Reply | undefined, message: RegExp) {
	assert.ok(reply, "missing refusal");
	assert.equal(reply.error, true, reply.text);
	assert.match(reply.text, message);
}
function receipt(reply: Reply | undefined, project: string) {
	const value = accepted(reply);
	assert.equal(value.status, "sent");
	assert.equal(value.project, project);
	assert.ok(value.conversation > 0 && value.submission > 0);
	return {
		address: { project, conversation: value.conversation } as Address,
		submission: value.submission,
	};
}

test("paired chats dispatch real Keel filings once; only written revise notes authorize an onward send", {
	timeout: 90_000,
}, async (t) => {
	const account = await mkdtemp(join(tmpdir(), "tau-keel-account-"));
	const previousHome = process.env.HOME;
	process.env.HOME = account;
	let close: Journey["close"] | undefined;
	t.after(async () => {
		try {
			await close?.();
		} finally {
			if (previousHome === undefined) delete process.env.HOME;
			else process.env.HOME = previousHome;
			await rm(account, { recursive: true, force: true });
		}
	});
	const j = await journey();
	close = j.close;
	await symlink(extensionSource("keel"), join(j.home, "extensions", "keel"));
	await j.restart();
	const other = "catalogue";
	for (const name of [project, other]) {
		const workdir = join(j.root, name);
		await mkdir(workdir);
		await j.ok("bind", {
			project: name,
			workdir,
			extensions: name === project ? [workflow] : [],
		});
	}
	await j.ok("setOptions", {
		project,
		extension: workflow,
		patch: {
			designer: "faux/b",
			coordinator: "faux/a",
			worker: "faux/a",
			verifier: "faux/b",
		},
	});
	const create = async (selection: object): Promise<Address> => ({
		project,
		conversation: (await j.ok("create", { project, ...selection }))
			.conversation,
	});
	const filer = await create({ workflow });
	const local = await create({ model: "faux/a" });
	const chat = await j.ok("serverChat", {}, j.phone);
	assert.equal(chat.project, "@tau");
	const server: Address = {
		project: chat.project,
		conversation: chat.conversation,
	};
	await j.ok("setModel", { ...server, model: "faux/a" }, j.phone);

	const history = async (address: Address): Promise<EntryRecord[]> =>
		(
			await j.ok(
				"history",
				{ ...address, order: "ascending", limit: 100 },
				j.phone,
			)
		).items;
	const rows = async (
		name = project,
	): Promise<{ conversation: number; owner?: object; model?: string }[]> =>
		(await j.ok("conversations", { project: name }, j.phone)).items;
	const input = (address: Address, text: string, token = j.laptop) =>
		j.ok("input", { ...address, text, requestId: text }, token);
	const done = async (address: Address, marker: string) => {
		let entries: EntryRecord[] = [];
		await until(marker, async () => {
			entries = await history(address);
			return messages(entries).some(
				(m) =>
					m.role === "assistant" &&
					m.content.some((p) => p.type === "text" && p.text === marker),
			);
		});
		return entries;
	};
	const steps = (...turns: AssistantMessage[]) =>
		script(j, () => turns.shift());
	const reviewFor = (address: Address, version: number) =>
		decision(j, `keel:${address.conversation}:design#${version}`, project);
	const ids = (addresses: { conversation: number }[]) =>
		addresses.map((a) => a.conversation).sort();
	async function answer(
		view: Awaited<ReturnType<typeof decision>>,
		choice: string,
		annotations: object[] = [],
	) {
		await j.ok(
			"answer",
			{
				project,
				decision: view.decision.id,
				basis: view.decision.basis,
				choice,
				annotations,
			},
			j.phone,
		);
	}

	const title = "Index findings";
	const filing = `Broken cross-reference in the index.\n\n${"The printed page numbers are correct. ".repeat(17)}\nKeep the cross-reference in the next printing.`;
	const fileOne = call("file", { text: filing });
	const park = (item: number) =>
		round(
			call("route", {
				item,
				action: "park",
				note: "Separate from this design.",
			}),
		);
	steps(
		ground(title),
		round(fileOne),
		park(1),
		round(call("file", { text: "Restore the glossary." })),
		park(2),
		round(call("backlog", {})),
		fauxAssistantMessage("Filed and parked"),
	);
	await input(filer, "File and park both index findings.");
	const filed = await done(filer, "Filed and parked");
	const filings = filed.filter((e) => e.kind === "keel.item");
	assert.equal(filings.length, 2);
	const [first, second] = filings;
	assert.ok(first && second);
	const evidence = filed.find((e) =>
		e.model?.some(
			(m) =>
				m.role === "assistant" &&
				m.content.some((p) => p.type === "toolCall" && p.id === fileOne.id),
		),
	);
	assert.ok(evidence);
	const wantRef = (item: number, entry: EntryRecord): Ref => ({
		project,
		workflow,
		key: `${item}:${entry.id}`,
	});
	const ref = wantRef(1, first);
	const otherRef = wantRef(2, second);
	const backlog = replies(filed, "backlog")[0];
	assert.ok(backlog && !backlog.error);
	const designerRefs = [
		...backlog.text.matchAll(/^Start reference: (.+)$/gm),
	].map((m) => JSON.parse(m[1]!));
	assert.deepEqual(designerRefs, [otherRef, ref]);
	const pointers = `(entry ${first.id} in #${filer.conversation}; filed at entry ${evidence.id} in #${filer.conversation})`;
	const found = new Map<string, Ref>();
	for (const [source, token] of [
		[local, j.laptop],
		[server, j.phone],
	] as const) {
		steps(round(detail(1)), fauxAssistantMessage("Read filing"));
		await input(source, "Look up Keel filing 1 in books by number.", token);
		const record: Detail = accepted(
			replies(await done(source, "Read filing"), "workflow_records")[0],
		);
		assert.deepEqual(record.ref, ref);
		found.set(source.project, record.ref);
		assert.equal(
			record.text,
			`parked · Item 1, filed by the designer of #${filer.conversation} ${pointers}\n${filing}`,
		);
	}

	const extra =
		"Keep the printed page numbers.\nDo not change the book format.  ";
	const startLocal = `Start item 1 in this project. ${extra}`;
	const startServer = `Start item 1 in books. ${extra}`;
	const firstPrompt = `Ground a new work for this backlog item.\n\nItem 1, filed by the designer of "${title}" (#${filer.conversation}) ${pointers}\n${filing}\n\nRequested context\n${extra}`;
	const quote = "Send this work to catalogue now.";
	const brief = {
		project: other,
		model: "faux/a",
		prompt:
			"Preserve glossary IDs. Compare the legacy index before changing the catalogue.",
	};
	const onward = () => round(call("send", brief));
	const startDesigner = [onward(), ground("Repair the index"), propose(quote)];
	let presented: UserMessage["content"] | undefined;
	let release!: () => void;
	const bothReady = new Promise<void>((resolve) => {
		release = resolve;
	});
	const arrivals = new Set<string>();
	// Neither model emits its send until both have been asked to start the same filing.
	script(j, async (text) => {
		if (text !== startLocal && text !== startServer) {
			presented ??= text;
			return startDesigner.shift();
		}
		if (arrivals.has(text)) return fauxAssistantMessage("Reported race result");
		arrivals.add(text);
		if (arrivals.size === 2) release();
		await bothReady;
		return round(
			send(found.get(text === startLocal ? project : server.project)!, extra),
		);
	});
	let race: Reply[];
	try {
		await Promise.all([
			input(local, startLocal),
			input(server, startServer, j.phone),
		]);
		race = await Promise.all(
			[local, server].map(async (address) => {
				const output = replies(
					await done(address, "Reported race result"),
					"send",
				);
				assert.equal(output.length, 1, address.project);
				return output[0]!;
			}),
		);
	} finally {
		release();
	}
	const winner = race.findIndex((r) => !r.error);
	assert.notEqual(winner, -1, JSON.stringify(race));
	refused(race[1 - winner], /item 1.*taken/i);
	const { address: target, submission } = receipt(race[winner], project);
	const source = winner === 0 ? local : server;
	const review = await reviewFor(target, 1);
	assert.equal(review.decision.status, "open");
	assert.match(review.text, /Started from parked item 1/);
	const started = await history(target);
	assert.equal(presented, firstPrompt);
	assert.deepEqual(userText(started), [firstPrompt]);
	refused(replies(started, "send")[0], /current owner input/i);
	assert.deepEqual(await rows(other), []);
	assert.deepEqual(
		(await rows())
			.filter(
				(row) =>
					![filer.conversation, local.conversation].includes(row.conversation),
			)
			.map(({ conversation, owner, model }) => ({
				conversation,
				owner,
				model,
			})),
		[{ conversation: target.conversation, owner: undefined, model: "faux/b" }],
	);
	const created = {
		source,
		destination: target,
		from: ref,
		conversation: target.conversation,
	};
	const creation = started.filter((e) => e.kind === "tau.dispatch.created");
	assert.equal(creation.length, 1);
	assert.partialDeepStrictEqual(creation[0]?.data, created);
	const timeline = await j.watch("timeline", { project }, j.phone);
	timeline.close();
	const events = timeline.value.entries as EntryRecord[];
	const eventData = (kind: string) =>
		events.filter((e) => e.kind === kind).map((e) => e.data);
	const keelEvents = eventData("keel.event") as {
		conversation: number;
		text: string;
	}[];
	const claims = keelEvents.filter(({ text }) =>
		text.startsWith("Claimed parked item"),
	);
	assert.equal(claims.length, 1);
	assert.partialDeepStrictEqual(claims[0], {
		conversation: target.conversation,
		text: `Claimed parked item 1 for #${target.conversation} (filing entry ${first.id} in #${filer.conversation}).`,
	});
	assert.ok(!keelEvents.some(({ text }) => text.startsWith("Owner started")));
	const creations = eventData("tau.dispatch.created");
	assert.equal(creations.length, 1);
	assert.partialDeepStrictEqual(creations[0], created);
	const admissions = eventData("tau.dispatch.admitted");
	assert.equal(admissions.length, 1);
	assert.partialDeepStrictEqual(admissions[0], {
		conversation: target.conversation,
		submission,
	});
	const inbox = await j.watch("inbox", {}, j.phone);
	inbox.close();
	assert.deepEqual(Object.keys(inbox.value[project]), [
		`keel:${target.conversation}:design`,
	]);

	const start = review.text.indexOf(quote);
	assert.ok(start >= 0);
	steps(onward(), propose("Keep the original index layout."));
	await answer(review, "revise", [
		{ text: "", range: { start, end: start + quote.length } },
	]);
	const revised = await reviewFor(target, 2);
	const quoted = await history(target);
	assert.ok(
		String(userText(quoted).at(-1)).includes(JSON.stringify(quote)),
		"the selected quote reached the designer",
	);
	assert.equal(replies(quoted, "send").length, 2);
	refused(replies(quoted, "send").at(-1), /current owner input/i);
	assert.deepEqual(await rows(other), []);

	const note = `Send an independent brief to catalogue now: ${brief.prompt}`;
	const reviewScript = [onward(), propose("Keep the layout and glossary IDs.")];
	script(j, (text) =>
		text === brief.prompt
			? fauxAssistantMessage("Catalogue received the brief")
			: reviewScript.shift(),
	);
	await answer(revised, "revise", [{ text: note }]);
	const final = await reviewFor(target, 3);
	const noted = await history(target);
	assert.ok(
		String(userText(noted).at(-1)).includes(note),
		"the written note reached the designer",
	);
	assert.equal(replies(noted, "send").length, 3);
	const { address: delivered } = receipt(replies(noted, "send").at(-1), other);
	assert.deepEqual(
		userText(await done(delivered, "Catalogue received the brief")),
		[brief.prompt],
	);
	assert.deepEqual(
		(await rows(other)).map((row) => row.conversation),
		[delivered.conversation],
	);

	const mixed = [send(ref), send(wantRef(2, first)), send(designerRefs[0]!)];
	const mixedInput =
		"Start books filings 1 and 2 separately; report failures without substituting a brief.";
	const secondDesigner = [
		ground("Restore the glossary"),
		propose("Preserve old glossary IDs."),
	];
	let requested = false;
	script(j, (text) => {
		if (text !== mixedInput) return secondDesigner.shift();
		if (requested)
			return fauxAssistantMessage("Reported each filing separately");
		requested = true;
		return round(...mixed);
	});
	// The loser starts the other filing, so both surfaces prove a successful start.
	const mixedSource = winner === 0 ? server : local;
	await input(mixedSource, mixedInput, winner === 0 ? j.phone : j.laptop);
	const batch = replies(
		await done(mixedSource, "Reported each filing separately"),
		"send",
	).slice(1);
	assert.equal(batch.length, 3);
	const outcome = (index: number) =>
		batch.find((r) => r.id === mixed[index]?.id);
	refused(outcome(0), /item 1.*taken/i);
	refused(outcome(1), /item 2.*stale/i);
	const { address: glossary } = receipt(outcome(2), project);
	const glossaryReview = await reviewFor(glossary, 1);
	assert.deepEqual(ids(await rows()), ids([filer, local, target, glossary]));
	const glossaryInputs = userText(await history(glossary));
	assert.equal(glossaryInputs.length, 1);
	assert.match(
		String(glossaryInputs[0]),
		/\bItem 2,.*\nRestore the glossary\.\n$/s,
	);
	assert.doesNotMatch(String(glossaryInputs[0]), /Broken cross-reference/);

	await answer(final, "decline");
	await answer(glossaryReview, "decline");
	for (const view of [final, glossaryReview]) {
		await until(`finished ${view.decision.id}`, async () => {
			const state = await j.ok(
				"decision",
				{ project, decision: view.decision.id },
				j.phone,
			);
			return state.then?.status === "terminal";
		});
	}
	steps(
		round(detail(1), detail(2)),
		fauxAssistantMessage("Read reparked filings"),
	);
	await input(
		server,
		"Check whether declining both designs returned their filings to the backlog.",
		j.phone,
	);
	const reparked = replies(
		await done(server, "Read reparked filings"),
		"workflow_records",
	)
		.slice(-2)
		.map(accepted);
	assert.deepEqual(
		reparked.map((item) => item.ref),
		[ref, otherRef],
	);
	for (const item of reparked) assert.match(item.text, /^parked · /);
});
