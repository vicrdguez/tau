import assert from "node:assert/strict";
import {
	glob,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import {
	type Annotation,
	conversationName,
	decision,
	eventLog,
	readProjectSnapshot,
	request,
	role,
	setConversationName,
} from "tau";
import { BACKGROUND_CONTEXT as ctx } from "tau/chord";
import {
	Codemode,
	CodingTools,
	type ConversationId,
	configure,
	createRegistry,
	defineDoc,
	type Extension,
	type JsonObject,
	MemoryStorage,
	openNodeSqliteStorage,
	type Tx,
} from "tau/durable";
import {
	createModels,
	fauxAnswer,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	openStore,
	renameConversation,
} from "tau/testing";
import { entry, extension, options } from "../src/extension.ts";
import { settings } from "../src/roles.ts";
import {
	BasisEntry,
	DocumentEntry,
	InputEntry,
	SeatDoc,
	WorkDoc,
} from "../src/work.ts";
import {
	expectReviewPublication,
	reviewPair,
} from "./fixtures/design-review.ts";
import { type NamingResponse, namingScript } from "./fixtures/naming-model.ts";
import { checkedRepo, git } from "./fixtures/repo.ts";
import { latch } from "./toy.ts";

const call = (name: string, args: JsonObject) =>
	fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
const grounded = {
	name: "Export books",
	playbook: "refactoring",
	route: "precedent",
};
const idle = fauxAssistantMessage("Waiting for the owner.");
async function setup(
	t: TestContext,
	cwd: string | null = process.cwd(),
	installed: Extension = extension,
	file?: string,
) {
	const registry = createRegistry();
	for (const e of [Codemode, CodingTools, installed]) registry.install(e);
	const provider = fauxProvider(),
		models = createModels();
	models.setProvider(provider.provider);
	const store = await openStore(
		file ? await openNodeSqliteStorage(file) : new MemoryStorage(),
		{ registry, models, settings: { afterFailedRun: "keep" } },
		ctx,
	);
	const h = store.harness;
	t.after(() => h.close(ctx));
	const commit = <T>(fn: (tx: Tx) => Promise<T>) => h.commit(fn, ctx);
	const opts = {
		designer: `faux/${provider.getModel().id}`,
		coordinator: "faux/c",
		worker: "faux/w",
		verifier: "other/v",
		architecture_seat_1: "seat/one",
		architecture_seat_2: "seat/two",
		architecture_judge: "judge/model",
	};
	await commit((tx) => options.set(tx, opts));
	const root = await h.root(ctx, { agent: { ...(await commit(entry)), cwd } });
	h.resume();
	const work = () => h.snapshot(WorkDoc, root.id, ctx);
	const entries = async () =>
		(await root.entries({}, 200, undefined, ctx)).items;
	async function settle() {
		for (;;) {
			const { tasks } = await h.inspect(ctx);
			if (!tasks.length) return;
			for (const { record } of tasks) {
				const end = await h.waitForTask(record.id, ctx);
				assert.notEqual(
					end.state.outcome.status,
					"faulted",
					JSON.stringify(end.state.outcome),
				);
			}
		}
	}
	async function runAt(
		id: ConversationId,
		...steps: Parameters<typeof provider.setResponses>[0]
	) {
		namingScript(provider, undefined, ...steps);
		const desk = (await h.conversation(id, ctx))!;
		await (
			await desk.submit({ type: "input", content: "Owner request" }, ctx)
		).wait(ctx);
		await settle();
	}
	const run = (...steps: Parameters<typeof provider.setResponses>[0]) =>
		runAt(root.id, ...steps);
	async function ask(key: string) {
		const ids = (await work())?.asked ?? {};
		const k = Object.keys(ids).find(
			(k) => k === key || k.startsWith(key + ":"),
		);
		assert.ok(k, JSON.stringify(ids));
		const d = await commit((tx) => decision(tx, ids[k]!));
		assert.ok(d?.status === "open");
		const basis = await commit((tx) => tx.entry(d.basis));
		return { ...d, text: (basis!.data as { text: string }).text };
	}
	async function answer(
		key: string,
		choice: string,
		annotations: Annotation[] = [],
		...steps: Parameters<typeof provider.setResponses>[0]
	) {
		const d = await ask(key);
		namingScript(provider, undefined, ...steps);
		assert.equal(
			(await fauxAnswer(store, d.id, { basis: d.basis, choice, annotations }))
				.kind,
			"answered",
		);
		await settle();
	}
	return {
		store,
		h,
		provider,
		opts,
		root,
		work,
		entries,
		run,
		runAt,
		ask,
		answer,
		settle,
		commit,
	};
}

async function toolResults(
	s: Awaited<ReturnType<typeof setup>>,
	name: string,
	id = s.root.id,
) {
	return (
		await (await s.h.conversation(id, ctx))!.entries({}, 200, undefined, ctx)
	).items
		.flatMap((e) => e.model ?? [])
		.filter((m) => m.role === "toolResult")
		.filter((m) => m.toolName === name);
}

test("the owner reviews changes and notes on the old basis, but binds the new proposal", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "keel-review-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = join(dir, "state.sqlite");
	let s = await setup(t, dir, extension, file);
	const first = "# Format\nCSV\n# Removed\nRetire this.",
		second = "# Format\nTSV\n# Added\nKeep the header.";
	await s.run(call("ground", grounded), call("propose", { document: first }));
	const d = await s.ask("design");
	const firstStamp = (await s.h.snapshot(SeatDoc, s.root.id, ctx))!.stamp;
	assert.equal(d.title, "Export books · review 1");
	assert.ok(d.text.endsWith(first));
	await expectReviewPublication(s, d, {
		body: first,
		number: 1,
		previous: null,
	});
	assert.doesNotMatch(d.text, /entry:|\bDesign \d+|keel:\d+:/);
	assert.equal(await conversationName(s.h, s.root.id, ctx), "Export books");
	await s.h.close(ctx);
	s = await setup(t, dir, extension, file);
	assert.equal((await s.ask("design")).id, d.id);
	const start = d.text.indexOf("CSV");
	await s.answer(
		"design",
		"revise",
		[{ text: "Use tabs", range: { start, end: start + 3 } }],
		call("propose", { document: second }),
	);
	const tagged = (await s.entries()).filter(
		(e) =>
			e.data &&
			typeof e.data === "object" &&
			Object.hasOwn(e.data, "tauReplyTo"),
	);
	assert.equal(tagged.length, 1);
	assert.equal(tagged[0]!.kind, InputEntry.kind);
	assert.equal((tagged[0]!.data as { tauReplyTo: string }).tauReplyTo, d.id);
	assert.match(JSON.stringify(tagged[0]!.model), /Use tabs/);
	const revised = await s.ask("design");
	assert.equal(revised.title, "Export books · review 2");
	const reviewStamp = (await s.h.snapshot(SeatDoc, s.root.id, ctx))!.stamp;
	assert.notEqual(reviewStamp, firstStamp);
	for (const expected of [
		/changed[^\n]*Format/i,
		/removed[^\n]*Removed/i,
		/added[^\n]*Added/i,
		/CSV/,
		/Use tabs/,
	])
		assert.match(revised.text, expected);
	assert.ok(revised.text.endsWith(second));
	await expectReviewPublication(s, revised, {
		body: second,
		number: 2,
		previous: reviewPair(d),
	});
	await s.answer("design", "approve");
	const w = await s.work();
	assert.notEqual(
		(await s.h.snapshot(SeatDoc, s.root.id, ctx))!.stamp,
		reviewStamp,
		"binding retires the reviewing turn",
	);
	const docs = (await s.entries()).filter((e) => e.kind === "keel.document");
	assert.equal(docs.length, 2);
	assert.equal(w?.design.bindings[0]?.document, docs[0]?.id);
	assert.notEqual(w?.design.bindings[0]?.document, revised.basis);
	assert.deepEqual((await s.ask("stuck")).choices, ["retry", "cancel"]);
});

test("an edited illustrated design survives deferral and restart, then the owner approves that revision in its own thread", async (t) => {
	const dir = await checkedRepo(t);
	const file = join(dir, "state.sqlite");
	const png = Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
		"base64",
	);
	await writeFile(join(dir, "layout.png"), png);
	let s = await setup(t, dir, extension, file);
	// The server normally sets this session document when it binds a project.
	const location = defineDoc<{ directory?: string }>({
		kind: "tau.attachment.location",
		version: 1,
		scope: "session",
		initial: () => ({}),
		checkpointWhen: () => false,
	});
	await s.commit(async (tx) => {
		(await tx.doc(location)).directory = join(dir, "attachments");
	});
	const source = s.root.id;
	await s.run(
		call("ground", grounded),
		call("file", { text: "An ordinary export finding" }),
		call("file", { text: "A parked import finding" }),
		call("route", { item: 2, action: "park", note: "Later" }),
		call("propose", {
			document:
				"# Layout\n\nShow the CSV header.\n\n{{figure:1}}\n\nUnchanged layout context.",
			details: "private-builder-sentinel",
			figures: [{ path: "layout.png", alt: "Layout preview" }],
		}),
	);
	const base = (await s.work())!.design.pending!.proposal;
	const initial = await s.ask("design");
	const image = /!\[Layout preview\]\(attachment:[^)]+\)/.exec(
		initial.text,
	)?.[0];
	assert.ok(image);
	await s.run(
		call("propose", {
			base,
			edits: [{ before: image, after: "{{figure:1}}" }],
			figures: [{ path: "missing.png", alt: "Failed capture" }],
		}),
		idle,
	);
	assert.match(
		JSON.stringify((await toolResults(s, "propose"))[0]?.content),
		/Could not capture figure/,
	);
	assert.deepEqual(await s.ask("design"), initial);
	await s.answer(
		"design",
		"revise",
		[{ text: "Use TSV instead." }],
		call("propose", {
			base,
			edits: [{ before: "CSV header", after: "TSV header" }],
		}),
	);
	const d = await s.ask("design");
	assert.deepEqual(d.choices, [
		"approve",
		"revise",
		"decline",
		"send to backlog",
	]);
	const illustrated = `# Layout\n\nShow the TSV header.\n\n${image}\n\nUnchanged layout context.`;
	assert.doesNotMatch(d.text, /Before|After|private-builder-sentinel/);
	await expectReviewPublication(s, d, {
		body: illustrated,
		number: 2,
		previous: reviewPair(initial),
	});
	const savedRevision = (await s.work())!.design.pending!.proposal;
	const stamp = (await s.h.snapshot(SeatDoc, source, ctx))!.stamp;
	const inputCount = (await s.entries()).filter(
		(e) => e.kind === "keel.input" && e.model?.length,
	).length;
	const start = d.text.indexOf("TSV header");
	assert.ok(start >= 0);
	const notes = [
		{
			range: { start, end: start + "TSV header".length },
			text: "Wait for the importer.",
		},
		{ text: "Keep the layout." },
	];
	await s.answer("design", "send to backlog", notes);
	assert.equal((await s.work())!.delivery.at, "unbuilt");
	assert.deepEqual((await s.work())!.design.bindings, []);
	assert.deepEqual((await s.work())!.asked, {});
	assert.notEqual((await s.h.snapshot(SeatDoc, source, ctx))!.stamp, stamp);
	assert.equal(
		(await s.entries()).filter(
			(e) => e.kind === "keel.input" && e.model?.length,
		).length,
		inputCount,
	);
	const { items: events } = await s.commit(async (tx) =>
		tx.scanEntries({ conversationId: await eventLog(tx) }, 100),
	);
	assert.equal(
		events.filter(
			(e) =>
				e.kind === "keel.event" &&
				/backlog.*3.*unpark/i.test(JSON.stringify(e.data)),
		).length,
		1,
	);
	const repeated = await fauxAnswer(s.store, d.id, {
		basis: d.basis,
		choice: "send to backlog",
		annotations: notes,
	});
	assert.ok(repeated.kind === "answered" && repeated.repeated);

	await rm(join(dir, "layout.png"));
	await s.h.close(ctx);
	s = await setup(t, dir, extension, file);
	assert.equal(s.root.id, source);
	const fresh = await s.commit(async (tx) =>
		role(tx, { ...(await entry(tx)), cwd: dir }, { kind: "ownerless" }),
	);
	await s.runAt(
		fresh,
		call("backlog", { query: "EXPORT BOOKS" }),
		call("backlog", { query: "unchanged layout context" }),
		call("backlog", { query: "private-builder-sentinel" }),
		call("backlog", { query: "ordinary export finding" }),
		idle,
	);
	const [finding, hidden, byText, byTitle] = await toolResults(
		s,
		"backlog",
		fresh,
	);
	for (const result of [byTitle, byText]) {
		assert.ok(result && !result.isError);
		const text = JSON.stringify(result.content);
		assert.match(
			text,
			new RegExp(`Item 3.*Saved design.*Export books.*#${source}`),
		);
		assert.doesNotMatch(text, /private-builder-sentinel|Wait for the importer/);
	}
	assert.match(JSON.stringify(hidden?.content), /No matching backlog items/);
	assert.match(
		JSON.stringify(finding?.content),
		/open.*Item 1.*ordinary export finding/,
	);
	await s.run(
		call("read_design", {}),
		call("propose", {
			base: savedRevision,
			edits: [{ before: "TSV", after: "PDF" }],
		}),
		call("route", { item: 2, action: "take", note: "Add scope" }),
		idle,
	);
	assert.match(
		JSON.stringify((await toolResults(s, "read_design"))[0]?.content),
		/TSV header.*private-builder-sentinel/s,
	);
	assert.ok((await toolResults(s, "propose"))[0]?.isError);
	assert.ok((await toolResults(s, "route"))[0]?.isError);
	await s.runAt(fresh, call("unpark", { item: 3 }), idle);
	const [report] = await toolResults(s, "unpark", fresh);
	assert.ok(report && !report.isError);
	assert.match(
		JSON.stringify(report.content),
		new RegExp(`reopened.*#${source}`, "i"),
	);
	assert.ok(!(await s.h.snapshot(SeatDoc, fresh, ctx))?.work);
	assert.ok(!(await s.h.snapshot(WorkDoc, fresh, ctx))?.root);

	const reopened = await s.ask("design");
	assert.notEqual(reopened.id, d.id);
	assert.notEqual(reopened.basis, d.basis);
	assert.equal(reopened.conversation, source);
	assert.deepEqual(reopened.choices, d.choices);
	assert.match(reopened.text, /reopened/i);
	assert.match(
		reopened.text,
		/"TSV header": Wait for the importer\.[\s\S]*Keep the layout\./,
	);
	assert.doesNotMatch(reopened.text, /Changes\n|private-builder-sentinel/);
	await expectReviewPublication(s, reopened, {
		body: illustrated,
		number: 3,
		previous: reviewPair(d),
	});
	const figure = /!\[Layout preview\]\(attachment:([^)]+)\)/.exec(
		reopened.text,
	)?.[1];
	assert.ok(figure);
	assert.deepEqual(
		(await s.commit((tx) => readProjectSnapshot(tx, figure))).bytes,
		png,
	);
	assert.equal((await s.work())!.delivery.at, "unbuilt");
	assert.equal(
		(await s.entries()).filter((e) => e.kind === "keel.document").length,
		2,
	);
	await s.answer("design", "approve", [], idle);
	const built = await s.work();
	assert.equal(built?.delivery.at, "build");
	assert.equal(built.design.bindings.at(-1)?.decision, reopened.id);
	assert.equal(built.design.bindings.at(-1)?.document, savedRevision);
});

test("a stale caller cannot reopen; concurrent requests reopen once and only the newest save is live", {
	timeout: 10000,
}, async (t) => {
	const dir = await checkedRepo(t);
	const both = latch<void>();
	let race = false,
		entered = 0,
		stale = true;
	const s = await setup(t, dir, {
		...extension,
		tools: extension.tools!.map((tool) =>
			tool.name !== "unpark"
				? tool
				: {
						...tool,
						async execute(args, api, ctx) {
							if (stale) {
								// Advance the caller's situation after its assistant wrote the tool call.
								await api.commit(async (tx) => {
									const seat = await tx.doc(SeatDoc, api.conversationId);
									const stamp = seat.stamp! + 1;
									seat.stamp = stamp;
									await tx.appendEntry(InputEntry, api.conversationId, {
										data: { stamp },
									});
								}, ctx);
							} else if (race) {
								if (++entered === 2) both.resolve();
								await both.promise;
							}
							return tool.execute(args, api, ctx);
						},
					},
		),
	});
	t.signal.addEventListener("abort", () => both.resolve(), { once: true });
	await s.run(
		call("ground", { ...grounded, route: "question" }),
		call("propose", { document: "Use one export format." }),
	);
	const original = await s.ask("design");
	const source = s.root.id;
	await s.answer("design", "send to backlog");
	const other = await s.commit(async (tx) =>
		role(
			tx,
			{ ...(await entry(tx)), cwd: process.cwd() },
			{ kind: "ownerless" },
		),
	);
	const third = await s.commit(async (tx) =>
		role(
			tx,
			{ ...(await entry(tx)), cwd: process.cwd() },
			{ kind: "ownerless" },
		),
	);
	await s.runAt(
		other,
		call("ground", { ...grounded, name: "Other work" }),
		call("propose", { document: "Unrelated design." }),
	);
	await s.runAt(other, call("unpark", { item: 1 }), idle);
	assert.match(
		JSON.stringify((await toolResults(s, "unpark", other))[0]?.content),
		/older situation/,
	);
	assert.equal((await s.work())!.asked.design, undefined);
	stale = false;
	const otherWork = await s.h.snapshot(WorkDoc, other, ctx);
	const otherSeat = await s.h.snapshot(SeatDoc, other, ctx);
	const open = call("unpark", { item: 1 });
	race = true;
	namingScript(s.provider, undefined, open, open, idle, idle);
	const runs = await Promise.all(
		[other, third].map(async (id) =>
			(await s.h.conversation(id, ctx))!.submit(
				{ type: "input", content: "Reopen the saved design" },
				ctx,
			),
		),
	);
	await Promise.all(runs.map((run) => run.wait(ctx)));
	await s.settle();
	race = false;
	const replies = await Promise.all(
		[other, third].map(async (id) => (await toolResults(s, "unpark", id))[0]!),
	);
	assert.equal(replies.filter((r) => !r.isError).length, 1);
	assert.match(
		JSON.stringify(replies.find((r) => r.isError)?.content),
		/no longer available/i,
	);
	assert.deepEqual(await s.h.snapshot(WorkDoc, other, ctx), otherWork);
	assert.deepEqual(await s.h.snapshot(SeatDoc, other, ctx), otherSeat);
	assert.ok(!(await s.h.snapshot(SeatDoc, third, ctx))?.work);
	assert.equal((await s.ask("design")).title, "Export books · decision 2");
	await s.answer("design", "send to backlog", [
		{ text: "Keep this deferred." },
	]);
	await s.runAt(
		other,
		call("unpark", { item: 1 }),
		call("backlog", {}),
		call("route", { item: 2, action: "take", note: "Take the saved design" }),
		idle,
	);
	assert.match(
		JSON.stringify((await toolResults(s, "unpark", other))[0]?.content),
		/no longer available/i,
	);
	const page = JSON.stringify(
		(await toolResults(s, "backlog", other))[0]?.content,
	);
	assert.match(page, /Item 2.*Saved design/);
	assert.doesNotMatch(page, /Item 1/);
	assert.ok((await toolResults(s, "route", other))[0]?.isError);
	const oldAnswer = await fauxAnswer(s.store, original.id, {
		basis: original.basis,
		choice: "approve",
		annotations: [],
	});
	assert.ok(
		oldAnswer.kind === "refused" && oldAnswer.refusal.code === "conflict",
	);
	await s.runAt(other, call("unpark", { item: 2 }), idle);
	assert.match((await s.ask("design")).text, /Keep this deferred\./);
	let prompt = "";
	await s.answer("design", "revise", [{ text: "Show both formats." }], (r) => {
		prompt = JSON.stringify(r.messages);
		return idle;
	});
	assert.match(prompt, /Show both formats/);
	assert.doesNotMatch(prompt, /Unrelated design/);
	assert.equal((await s.work())!.delivery.at, "unbuilt");
	assert.equal(
		(await s.h.snapshot(WorkDoc, source, ctx))!.design.pending,
		null,
	);
	await s.run(call("propose", { document: "Offer CSV and TSV." }));
	await s.answer("design", "send to backlog");
	await s.run(call("request_cancel", { reason: "Not needed." }));
	await s.answer("cancel", "continue");
	assert.equal((await s.work())!.design.pending?.at, "deferred");
	await s.run(call("request_cancel", {}));
	await s.answer("cancel", "cancel");
	assert.equal((await s.work())!.delivery.at, "closed");
	await s.runAt(other, call("backlog", {}), call("unpark", { item: 3 }), idle);
	assert.match(
		JSON.stringify((await toolResults(s, "backlog", other))[0]?.content),
		/No matching backlog items/,
	);
	assert.match(
		JSON.stringify((await toolResults(s, "unpark", other))[0]?.content),
		/no longer available/i,
	);
});

test("an issued three-choice design decision still rejects deferral and accepts revise", async (t) => {
	const s = await setup(t, await checkedRepo(t));
	await s.run(
		call("ground", grounded),
		call("propose", { document: "Review an existing export design." }),
	);
	const next = await s.ask("design");
	const { answer: answerTask } = await import("../src/agent.ts");
	const issued = await s.commit(async (tx) => {
		const basis = await tx.appendEntry(BasisEntry, s.root.id, {
			data: { text: next.text },
		});
		const d = await request(tx, {
			subject: next.subject,
			conversation: next.conversation,
			title: next.title,
			basis,
			choices: ["approve", "revise", "decline"] as [string, ...string[]],
			then: answerTask,
			requestedAt: next.requestedAt,
		});
		(await tx.doc(WorkDoc, s.root.id)).asked.design = d.id;
		return d;
	});
	const wrong = await fauxAnswer(s.store, issued.id, {
		basis: issued.basis,
		choice: "send to backlog",
		annotations: [],
	});
	assert.ok(
		wrong.kind === "refused" && wrong.refusal.code === "unknown_choice",
	);
	const superseded = await fauxAnswer(s.store, next.id, {
		basis: next.basis,
		choice: "send to backlog",
		annotations: [],
	});
	assert.ok(
		superseded.kind === "refused" && superseded.refusal.code === "not_open",
	);
	await s.answer("design", "revise", [], idle);
	assert.equal((await s.work())!.design.pending, null);
});

test("a review reply quoting the basis without written notes has no authority marker", async (t) => {
	const cwd = await mkdtemp(join(tmpdir(), "keel-quoted-review-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const s = await setup(t, cwd);
	const document = "Use CSV for the export.";
	await s.run(call("ground", grounded), call("propose", { document }));
	const old = await s.ask("design");
	const start = old.text.indexOf(document);
	await s.answer(
		"design",
		"revise",
		[{ text: "  ", range: { start, end: start + document.length } }],
		idle,
	);
	const delivered = (await s.entries()).find(
		(e) =>
			e.kind === InputEntry.kind &&
			JSON.stringify(e.model)?.includes("Owner chose revise"),
	);
	assert.ok(delivered);
	assert.ok(!Object.hasOwn(delivered.data as object, "tauReplyTo"));
});

test("reviews describe builder details without exposing them, including details-only revisions", async (t) => {
	const root = await checkedRepo(t);
	const s = await setup(t, root);
	const document = "# Format\nUse TSV.";
	const first = "Retain all existing headers.";
	const revision = "Retain only supported headers.";
	await s.run(
		call("ground", grounded),
		call("propose", { document, details: first }),
	);
	const issued = await s.ask("design");
	assert.match(
		issued.text,
		/> Builder details \(4 words\) go to the build with this design\.\n\n# Format\nUse TSV\.$/,
	);
	assert.doesNotMatch(issued.text, /Retain all/);
	await s.answer(
		"design",
		"revise",
		[],
		call("propose", { document, details: revision }),
	);
	const next = await s.ask("design");
	assert.equal(next.title, "Export books · review 2");
	assert.match(next.text, /> Changes\n> Builder details changed\./);
	await expectReviewPublication(s, next, {
		body: document,
		number: 2,
		previous: reviewPair(issued),
	});
	assert.doesNotMatch(next.text, /Retain (all|only)|Changed: Format/);
	await s.answer("design", "approve");
	const approved = (await s.work())?.design.bindings.at(-1)?.document;
	assert.ok(approved);
	assert.deepEqual((await s.commit((tx) => tx.entry(approved)))?.data, {
		text: document,
		details: revision,
	});
});

test("review guidance distinguishes the Ground choice from successful designer reads", async (t) => {
	let replays = 0;
	const s = await setup(t, process.cwd(), {
		...extension,
		tools: extension.tools!.map((tool) =>
			tool.name !== "playbook"
				? tool
				: {
						...tool,
						async execute(args, api, ctx) {
							const first = await tool.execute(args, api, ctx);
							assert.deepEqual(await tool.execute(args, api, ctx), first);
							replays++;
							return first;
						},
					},
		),
	});
	await s.run(
		call("ground", grounded),
		call("playbook", { name: "design-guide" }),
		call("playbook", { name: "feature" }),
		call("playbook", { name: "design-guide" }),
		call("playbook", { name: "not-a-playbook" }),
		call("propose", { document: "Use tabs." }),
	);
	assert.equal(replays, 4);
	assert.deepEqual((await s.work())?.guidance, [
		{ role: "designer", kind: "playbook", name: "design-guide" },
		{ role: "designer", kind: "playbook", name: "feature" },
	]);
	assert.equal(
		(await s.ask("design")).text.split("\n").filter(Boolean)[1],
		"> Guidance: playbook refactoring, chosen at Ground. The designer read design-guide and feature. Principles read: none.",
	);
	await s.answer(
		"design",
		"revise",
		[],
		call("principle", { name: "model-the-domain" }),
		call("propose", { document: "Use spaces." }),
	);
	assert.match(
		(await s.ask("design")).text,
		/Principles read: model-the-domain\./,
	);
});

test("propose names every unread or unknown principle and publishes nothing", async (t) => {
	const s = await setup(t);
	await s.run(call("ground", grounded), idle);
	const worker = await s.commit(async (tx) => {
		const opts = await options.read(tx);
		const id = await role(
			tx,
			settings(
				"worker",
				{ ...opts, worker: opts.designer },
				process.cwd(),
				extension,
			),
			{ kind: "ownerless" },
		);
		Object.assign(await tx.doc(SeatDoc, id), {
			role: "worker",
			work: s.root.id,
		});
		return id;
	});
	const seat = await s.h.conversation(worker, ctx);
	assert.ok(seat);
	s.provider.setResponses([
		call("principle", { name: "prove-it-works" }),
		idle,
	]);
	await (
		await seat.submit({ type: "input", content: "Read guidance." }, ctx)
	).wait(ctx);
	await s.settle();
	assert.deepEqual((await s.work())?.guidance, [
		{ role: "worker", kind: "principle", name: "prove-it-works" },
	]);

	await s.run(
		call("playbook", { name: "design-guide" }),
		call("propose", {
			document: [
				"## Principles that shaped this",
				"- `model-the-domain` changed the data shape.",
				"### Verification",
				"`prove-it-works` changed the check.",
				"1. `design-guide` is a playbook, not a principle.",
				"2. `not-a-principle` is unknown.",
			].join("\n"),
		}),
		idle,
	);

	const entries = await s.entries();
	const result = entries
		.flatMap((e) => e.model ?? [])
		.find((m) => m.role === "toolResult" && m.toolName === "propose");
	assert.ok(result?.role === "toolResult" && result.isError);
	const error = JSON.stringify(result.content);
	for (const name of [
		"model-the-domain",
		"prove-it-works",
		"design-guide",
		"not-a-principle",
	])
		assert.ok(error.includes(name), error);
	assert.match(error, /read.*with `principle`.*propos/i);
	assert.equal(
		entries.some((e) => e.kind === "keel.document"),
		false,
	);
	assert.deepEqual((await s.work())?.asked, {});
});

test("propose accepts designer reads of bundled and project principles across review rounds", async (t) => {
	const cwd = await mkdtemp(join(tmpdir(), "keel-principles-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	await mkdir(join(cwd, ".keel/principles"), { recursive: true });
	await writeFile(
		join(cwd, ".keel/principles/export-policy.md"),
		"---\ndescription: Keep exports compatible.\n---\nKeep the header.\n",
	);
	const s = await setup(t, cwd);
	const first = [
		"```md",
		"## Principles that shaped this",
		"- `example-only` is not a claim.",
		"```",
		"## Principles that shaped this",
		"`model-the-domain` changed the data shape.",
		"* `export-policy` kept the header.",
		"```md",
		"## This example is not a heading",
		"- `example-only` is still not a claim.",
		"```",
		"## Alternatives",
		"- `outside-the-section` is not a claim.",
	].join("\n");
	await s.run(
		call("ground", grounded),
		call("principle", { name: "model-the-domain" }),
		call("principle", { name: "export-policy" }),
		call("propose", { document: first }),
	);
	assert.ok((await s.ask("design")).text.endsWith(first));

	const revised =
		"## Principles that shaped this\n1) `export-policy` kept the header in TSV.";
	await s.answer(
		"design",
		"revise",
		[],
		call("propose", { document: revised }),
	);
	assert.ok((await s.ask("design")).text.endsWith(revised));
});

test("propose accepts a document without the section and ignores builder details", async (t) => {
	const s = await setup(t);
	const document = "# Format\n`model-the-domain` changed the data shape.";
	await s.run(
		call("ground", grounded),
		call("propose", {
			document,
			details:
				"## Principles that shaped this\n- `not-a-principle` is in the details.",
		}),
	);
	const review = (await s.ask("design")).text;
	assert.ok(review.includes(document));
	assert.doesNotMatch(review, /not-a-principle/);
});

test("the first investigation round starts naming without blocking the designer", {
	timeout: 3000,
}, async (t) => {
	const s = await setup(t);
	const naming = latch<void>(),
		next = latch<void>(),
		finishRound = latch<void>(),
		release = latch<void>();
	t.signal.addEventListener(
		"abort",
		() => {
			finishRound.resolve();
			release.resolve();
		},
		{ once: true },
	);
	const firstPrompt = "Let readers download their books as CSV.";
	const name = "Download books as CSV";
	let prompts: unknown[] = [],
		selected: string | undefined;
	namingScript(
		s.provider,
		async (request, _options, _state, model) => {
			prompts = request.messages.flatMap((m) =>
				m.role === "user" ? [m.content] : [],
			);
			selected = model.id;
			naming.resolve();
			await release.promise;
			return fauxAssistantMessage(name);
		},
		call("backlog", {}),
		async () => {
			next.resolve();
			await finishRound.promise;
			return idle;
		},
	);
	try {
		const run = await s.root.submit(
			{ type: "input", content: firstPrompt },
			ctx,
		);
		await Promise.all([naming.promise, next.promise]);
		finishRound.resolve();
		assert.equal((await run.wait(ctx)).status, "done");
		assert.equal(await conversationName(s.h, s.root.id, ctx), undefined);
		assert.deepEqual(prompts, [firstPrompt]);
		assert.equal(selected, s.provider.getModel().id);
		release.resolve();
		await s.settle();
		assert.equal(await conversationName(s.h, s.root.id, ctx), name);
		assert.ok(!(await s.work())?.root, "naming must not Ground the work");
	} finally {
		finishRound.resolve();
		release.resolve();
	}

	await s.run(
		call("ground", grounded),
		call("propose", { document: "Export CSV." }),
	);
	assert.equal(await conversationName(s.h, s.root.id, ctx), name);
	assert.equal((await s.work())?.name, name);
	assert.equal(
		(await s.ask("design")).title,
		"Download books as CSV · review 1",
	);
});

test("an owner rename wins over an in-flight proposal and Ground", {
	timeout: 3000,
}, async (t) => {
	const s = await setup(t);
	const naming = latch<void>(),
		release = latch<void>();
	t.signal.addEventListener("abort", () => release.resolve(), { once: true });
	namingScript(
		s.provider,
		async () => {
			naming.resolve();
			await release.promise;
			return fauxAssistantMessage("Name from the model");
		},
		idle,
	);
	try {
		const run = await s.root.submit(
			{ type: "input", content: "Rename the exports panel." },
			ctx,
		);
		await naming.promise; // A run with no tools still asks for a name.
		assert.equal((await run.wait(ctx)).status, "done");
		assert.equal(
			await s.commit((tx) => renameConversation(tx, s.root.id, "Owner's name")),
			true,
		);
		release.resolve();
		await s.settle();
	} finally {
		release.resolve();
	}
	assert.equal(await conversationName(s.h, s.root.id, ctx), "Owner's name");
	await s.run(call("ground", grounded), idle);
	assert.equal((await s.work())?.name, "Owner's name");
	assert.equal(await conversationName(s.h, s.root.id, ctx), "Owner's name");

	await s.commit((tx) =>
		renameConversation(tx, s.root.id, "Renamed after Ground"),
	);
	await s.run(call("propose", { document: "Export CSV." }));
	assert.equal(
		(await s.ask("design")).title,
		"Renamed after Ground · review 1",
	);
});

test("a failed naming attempt is not retried in later rounds or after reopening", {
	timeout: 3000,
}, async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "keel-name-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = join(dir, "state.sqlite");
	let s = await setup(t, dir, extension, file);
	const id = s.root.id;
	let attempts = 0;
	const fail: NamingResponse = () => {
		attempts++;
		return fauxAssistantMessage("", {
			stopReason: "error",
			errorMessage: "Naming unavailable",
		});
	};
	const investigate = async () => {
		namingScript(
			s.provider,
			fail,
			call("backlog", {}),
			call("backlog", {}),
			idle,
		);
		assert.equal(
			(
				await (
					await s.root.submit({ type: "input", content: "First prompt" }, ctx)
				).wait(ctx)
			).status,
			"done",
		);
		await s.settle();
		assert.equal(await conversationName(s.h, id, ctx), undefined);
		assert.equal(attempts, 1);
	};
	await investigate();
	await s.h.close(ctx);
	s = await setup(t, dir, extension, file);
	assert.equal(s.root.id, id);
	await investigate();
	await s.run(
		call("ground", { ...grounded, name: "  Export   books  " }),
		idle,
	);
	assert.equal(await conversationName(s.h, id, ctx), "Export books");
	assert.equal((await s.work())?.name, "Export books");
});

test("recovery does not repeat an interrupted naming request", {
	timeout: 3000,
}, async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "keel-name-interrupted-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = join(dir, "state.sqlite");
	const first = await setup(t, dir, extension, file);
	const naming = latch<void>(),
		stopped = latch<void>();
	t.signal.addEventListener("abort", () => stopped.resolve(), { once: true });
	namingScript(
		first.provider,
		async (_request, options) => {
			const signal = options?.signal;
			if (signal?.aborted) stopped.resolve();
			else
				signal?.addEventListener("abort", () => stopped.resolve(), {
					once: true,
				});
			naming.resolve();
			await stopped.promise;
			return fauxAssistantMessage("Interrupted model response");
		},
		call("backlog", {}),
		idle,
	);
	const run = await first.root.submit(
		{ type: "input", content: "Keep the book cover." },
		ctx,
	);
	await naming.promise;
	assert.equal((await run.wait(ctx)).status, "done");
	await first.h.close(ctx);

	const reopened = await setup(t, dir, extension, file);
	await reopened.settle();
	assert.equal(reopened.provider.state.callCount, 0);
	assert.equal(
		await conversationName(reopened.h, reopened.root.id, ctx),
		undefined,
	);
});

test("unnamed Keel roles and ordinary chats never request a work name", async (t) => {
	const s = await setup(t);
	const model = { provider: "faux", modelId: s.provider.getModel().id };
	const worker = await s.commit(async (tx) => {
		const opts = await options.read(tx);
		const id = await role(
			tx,
			settings(
				"worker",
				{ ...opts, worker: opts.designer },
				process.cwd(),
				extension,
			),
			{ kind: "ownerless" },
		);
		Object.assign(await tx.doc(SeatDoc, id), {
			role: "worker",
			work: s.root.id,
			stamp: 0,
		});
		return id;
	});
	const chat = await s.commit((tx) =>
		role(tx, { model, extensions: { add: [] } }, { kind: "ownerless" }),
	);
	let attempts = 0;
	for (const id of [worker, chat]) {
		namingScript(
			s.provider,
			() => {
				attempts++;
				return fauxAssistantMessage("This is not a work");
			},
			call("read", { path: "package.json" }),
			idle,
		);
		const c = (await s.h.conversation(id, ctx))!;
		assert.equal(
			(
				await (
					await c.submit({ type: "input", content: "Check the package." }, ctx)
				).wait(ctx)
			).status,
			"done",
		);
		await s.settle();
		assert.equal(await conversationName(s.h, id, ctx), undefined);
	}
	assert.equal(attempts, 0);
});

test("Ground rejects 51 characters and accepts a 50-character work name", async (t) => {
	const s = await setup(t);
	const name = "X".repeat(50);
	await s.run(call("ground", { ...grounded, name: name + "X" }), idle);
	const refusal = (await s.entries())
		.flatMap((e) => e.model ?? [])
		.find((m) => m.role === "toolResult" && m.toolName === "ground");
	assert.ok(refusal?.role === "toolResult" && refusal.isError);
	assert.ok(!(await s.work())?.root);
	assert.equal(await conversationName(s.h, s.root.id, ctx), undefined);
	await s.run(call("ground", { ...grounded, name }), idle);
	assert.equal(await conversationName(s.h, s.root.id, ctx), name);
});

test("a decision before Ground uses the conversation name if available", async (t) => {
	const s = await setup(t);
	await s.run(
		call("file", { text: "Keep the page numbers" }),
		call("request_cancel", {}),
	);
	const cancel = await s.ask("cancel");
	assert.equal(cancel.title, "Work · cancel?");
	assert.equal(cancel.text, "Cancel this work, or continue it unchanged.");
	let resumed = false;
	await s.answer("cancel", "continue", [{ text: "Keep looking." }], () => {
		resumed = true;
		return idle;
	});
	assert.equal(resumed, false);
	await s.commit((tx) => setConversationName(tx, s.root.id, "Read the book"));
	await s.run(call("request_cancel", {}));
	assert.equal((await s.ask("cancel")).title, "Read the book · cancel?");
});

test("Ground and research playbooks leave outcome routing to the designer instructions", async (t) => {
	const s = await setup(t, await checkedRepo(t));
	await s.run(
		call("ground", { ...grounded, playbook: "investigation" }),
		call("playbook", { name: "investigation" }),
		call("playbook", { name: "prototype" }),
		idle,
	);
	await t.test("Ground confirms without ordering a proposal", async () => {
		const [result] = await toolResults(s, "ground");
		assert.ok(result && !result.isError);
		const [block] = result.content;
		assert.ok(block?.type === "text");
		assert.equal(block.text.split("\n")[0], "Ground recorded.");
	});
	const playbooks = (await toolResults(s, "playbook")).flatMap(
		({ isError, content: [block] }) =>
			!isError && block?.type === "text" ? [block.text] : [],
	);
	for (const [name, evidence] of [
		["Investigation", /cited answer/],
		["Prototype", /variants.*evidence/],
	] as const) {
		await t.test(`${name} gives findings without a chat-only exit`, () => {
			const text = playbooks.find((text) => text.startsWith(`### ${name}\n`));
			assert.ok(text);
			const reply =
				text.split("\n").find((line) => line.startsWith("**Reply")) ?? "";
			assert.doesNotMatch(reply, /without calling `propose`/);
			assert.match(reply, /Choose who decides/);
			assert.match(reply, evidence);
		});
	}
});

test("request_cancel refuses blank reasons without opening a decision", async (t) => {
	const s = await setup(t, await checkedRepo(t));
	await s.run(
		call("ground", grounded),
		call("request_cancel", { reason: " \n\t" }),
		idle,
	);
	assert.ok((await toolResults(s, "request_cancel")).some((r) => r.isError));
	assert.deepEqual((await s.work())?.asked, {});
});

for (const annotated of [false, true]) {
	test(`Continue returns a no-work recommendation to the designer ${annotated ? "with annotations" : "without annotations"}`, async (t) => {
		const s = await setup(t, await checkedRepo(t));
		const evidence = "The export fixture already has the requested header.";
		const reason = `No change is needed.\n\n${evidence}`;
		const recommend = call("request_cancel", { reason });
		await s.run(call("ground", grounded), recommend);
		const cancel = await s.ask("cancel");
		assert.deepEqual(cancel.choices, ["cancel", "continue"]);
		assert.ok(cancel.text.includes(reason), cancel.text);
		const start = cancel.text.indexOf(evidence);
		const annotations = annotated
			? [
					{ text: "Check the TSV export too." },
					{
						text: "That fixture only covers CSV.",
						range: { start, end: start + evidence.length },
					},
				]
			: [];
		const deliveries: string[][] = [];
		const receive: NamingResponse = ({ messages }) => {
			deliveries.push(
				messages
					.filter((m) => m.role === "user")
					.map((m) =>
						typeof m.content === "string"
							? m.content
							: m.content
									.map((p) => (p.type === "text" ? p.text : ""))
									.join(""),
					),
			);
			return idle;
		};
		await s.answer("cancel", "continue", annotations, receive);
		assert.equal(deliveries.length, 1, "Continue must run the designer");
		assert.ok(deliveries[0]!.includes("Owner request"));
		const continued = deliveries[0]!.at(-1)!;
		assert.match(continued, /Owner chose continue/);
		assert.ok(continued.includes(reason), continued);
		if (annotated) {
			assert.match(continued, /Check the TSV export too/);
			assert.ok(
				continued.includes(`"${evidence}": That fixture only covers CSV.`),
				continued,
			);
		}
		assert.equal((await s.work())?.delivery.at, "unbuilt");
		assert.deepEqual((await s.work())?.asked, {});

		if (!annotated) {
			await s.run(recommend);
			await s.answer("cancel", "cancel", [], receive);
			assert.equal(deliveries.length, 1, "Cancel must not run the designer");
			const d = (await s.work())?.delivery;
			assert.ok(d?.at === "closed" && d.outcome === "cancelled");
		}
	});
}

test("reasoned cancellation does not resume a designer while or after a pending review", async (t) => {
	const s = await setup(t, await checkedRepo(t));
	await s.run(
		call("ground", grounded),
		call("propose", { document: "Use TSV." }),
	);
	const review = await s.ask("design");
	const reason = "The existing CSV already has headers.";
	const recommend = call("request_cancel", { reason });
	let resumed = false;
	const receive = () => {
		resumed = true;
		return idle;
	};
	await s.run(recommend);
	assert.ok((await s.ask("cancel")).text.includes(reason));
	await s.answer("cancel", "continue", [], receive);
	assert.equal(resumed, false);
	assert.equal((await s.ask("design")).id, review.id);

	await s.run(recommend);
	await s.answer("design", "revise", [], idle);
	await s.answer("cancel", "continue", [], receive);
	assert.equal(resumed, false);
	assert.deepEqual((await s.work())?.asked, {});
});

test("Ground refuses ambiguous and the designer reaches review without asking the owner first", async (t) => {
	const s = await setup(t);
	await s.run(
		call("ground", {
			...grounded,
			route: "ambiguous",
			readings: ["Export files", "Print pages"],
		}),
		idle,
	);
	assert.ok(!(await s.work())?.root);
	await s.run(
		call("ground", grounded),
		call("propose", {
			document: "# Format\nRecommend CSV; TSV is also possible.",
		}),
	);
	assert.deepEqual(Object.keys((await s.work())!.asked), ["design"]);
	await s.answer("design", "revise", [], idle);
	await s.run(call("request_cancel", {}));
	assert.equal((await s.ask("cancel")).title, "Export books · cancel?");
	await s.answer("cancel", "continue");
	assert.equal((await s.work())?.delivery.at, "unbuilt");
	await s.run(call("request_cancel", {}));
	await s.answer("cancel", "cancel");
	assert.equal((await s.work())?.delivery.at, "closed");
});

test("Ground resolves exact immutable references before adopting", async (t) => {
	const root = await checkedRepo(t);
	await symlink("book", join(root, "link"));
	git(root, "add", "link");
	git(root, "commit", "-m", "link");
	const sha = git(root, "rev-parse", "HEAD");
	const s = await setup(t, root);
	const ground = (reference: string) =>
		call("ground", { ...grounded, route: "reference", reference });
	await s.run(
		call("ground", { ...grounded, playbook: "missing" }),
		ground("decision:absent#1"),
		ground("entry:99/99"),
		ground(`git:${sha}:`),
		ground(`git:${sha}:missing`),
		idle,
	);
	assert.ok(!(await s.work())?.root);
	await s.run(ground(`git:${sha}:link`), idle);
	assert.equal((await s.work())?.design.route?.route, "reference");
	await s.run(
		ground(`git:${sha}:book`),
		call("propose", { document: "The book format." }),
	);
	const ref = (await s.work())?.design.bindings[0];
	assert.equal(ref?.route, "reference");
	assert.ok(ref);
	await s.run(ground(`entry:${s.root.id}/${ref.document}`), idle);
	assert.equal((await s.work())?.design.route?.route, "reference");
	await s.run(
		call("ground", grounded),
		call("propose", { document: "Another design" }),
	);
	const review = await s.ask("design");
	await s.answer("design", "approve");
	const reuse = ground(`decision:${review.id}`);
	await s.run(reuse, idle);
	assert.equal((await s.work())?.design.route, null);
	assert.equal((await s.work())?.design.bindings.at(-1)?.decision, review.id);
	const next = await s.h.createConversation(
		{
			ownership: { kind: "ownerless" },
			agent: { ...(await s.commit(entry)), cwd: root },
		},
		ctx,
	);
	namingScript(s.provider, undefined, ground(`decision:${review.id}`), idle);
	await (
		await next.submit(
			{ type: "input", content: "Use the approved design." },
			ctx,
		)
	).wait(ctx);
	await s.settle();
	assert.deepEqual((await s.h.snapshot(WorkDoc, next.id, ctx))?.design.route, {
		route: "reference",
		reference: `decision:${review.id}`,
	});
});

test("a delayed first execution uses the stamp at its assistant, and replay uses its receipt", async (t) => {
	let stale = false;
	const replies: unknown[] = [];
	const s = await setup(t, process.cwd(), {
		...extension,
		tools: extension.tools!.map((tool) =>
			tool.name !== "propose"
				? tool
				: {
						...tool,
						async execute(args, api, ctx) {
							if (stale)
								await api.commit(async (tx) => {
									// Reproduce the raw history a delayed tool sees after another situation was placed.
									const seat = await tx.doc(SeatDoc, api.conversationId);
									const stamp = seat.stamp! + 1;
									seat.stamp = stamp;
									await tx.appendEntry(InputEntry, api.conversationId, {
										data: { stamp },
									});
								}, ctx);
							const first = await tool.execute(args, api, ctx);
							replies.push(first);
							if (!stale) replies.push(await tool.execute(args, api, ctx));
							return first;
						},
					},
		),
	});
	await s.run(call("ground", grounded), call("propose", { document: "First" }));
	assert.equal(replies.length, 2);
	assert.deepEqual(replies[0], replies[1]);
	const issued = await s.ask("design");
	stale = true;
	await s.answer(
		"design",
		"revise",
		[],
		call("propose", { document: "Delayed" }),
		idle,
	);
	assert.equal((replies.at(-1) as { isError: boolean }).isError, true);
	assert.equal(
		(await s.entries()).filter((e) => e.kind === "keel.document").length,
		1,
	);
	assert.equal((await s.work())?.design.pending, null);
	stale = false;
	await s.run(call("propose", { document: "Next" }));
	await expectReviewPublication(s, await s.ask("design"), {
		body: "Next",
		number: 2,
		previous: reviewPair(issued),
	});
});

test("a failed delivery opens one cause-specific stuck decision and retry can propose", async (t) => {
	const s = await setup(t);
	await s.run(
		call("ground", grounded),
		call("propose", { document: "First draft" }),
	);
	await s.commit((tx) =>
		options.set(tx, { ...s.opts, designer: "absent/unavailable" }),
	);
	await s.answer(
		"design",
		"revise",
		[{ text: "A unique owner note" }],
		fauxAssistantMessage("", {
			stopReason: "error",
			errorMessage: "Invalid request",
		}),
	);
	const stuck = await s.ask("stuck");
	assert.equal(stuck.title, "Export books · stuck");
	assert.doesNotMatch(stuck.text, /entry:|\bDesign \d+|keel:\d+:/);
	assert.match(stuck.text, /Invalid request/i);
	assert.match(stuck.text, /A unique owner note/);
	assert.equal(Object.keys((await s.work())!.asked).length, 1);
	assert.deepEqual(stuck.choices, ["retry", "cancel"]);
	await s.answer(
		"stuck",
		"retry",
		[],
		call("propose", { document: "Second draft" }),
	);
	assert.deepEqual(Object.keys((await s.work())!.asked), ["design"]);
	assert.match((await s.ask("design")).text, /Second draft/);
	assert.equal(
		(await s.entries()).filter((e) => e.kind === "keel.document").length,
		2,
	);
});

test("an owner answer stranded behind a failed designer run is reported with its cause", {
	timeout: 5000,
}, async (t) => {
	const s = await setup(t);
	await s.run(
		call("ground", grounded),
		call("propose", { document: "Use green." }),
	);
	const entered = latch<void>(),
		release = latch<void>();
	s.provider.setResponses([
		async () => {
			entered.resolve();
			await release.promise;
			return fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: "Invalid request",
			});
		},
	]);
	await s.root.submit({ type: "input", content: "Another thought" }, ctx);
	await entered.promise;
	const d = await s.ask("design");
	await fauxAnswer(s.store, d.id, {
		basis: d.basis,
		choice: "revise",
		annotations: [],
	});
	for (let i = 0; ; i++) {
		const stamp = (await s.h.snapshot(SeatDoc, s.root.id, ctx))?.stamp;
		if (
			stamp &&
			(
				await s.commit((tx) =>
					tx.submissionByRequest(s.root.id, `keel:${s.root.id}:input:${stamp}`),
				)
			)?.status === "queued"
		)
			break;
		assert.ok(i < 200);
		await new Promise((r) => setTimeout(r, 5));
	}
	release.resolve();
	await s.settle();
	const stucks = Object.entries((await s.work())!.asked).filter(([key]) =>
		key.startsWith("stuck:"),
	);
	const reasons = await s.commit(async (tx) =>
		Promise.all(
			stucks.map(async ([, id]) => {
				const d = await decision(tx, id);
				return (await tx.entry(d!.basis))?.data;
			}),
		),
	);
	assert.match(JSON.stringify(reasons), /queued|stranded/i);
});

test("open roles retain project extensions while closed seats cannot gain project tools", async (t) => {
	const s = await setup(t);
	const o = {
		...(await s.commit((tx) => options.read(tx))),
		challenger: "faux/challenger",
	};
	const agent = settings("designer", o, null, extension);
	assert.deepEqual(agent.extensions, { add: [extension] });
	assert.ok(agent.tools && "remove" in agent.tools);
	assert.ok(agent.tools.remove.some((t) => t.name === "edit"));
	assert.ok(!extension.tools?.some((t) => t.name === "ask"));
	assert.match(agent.instructions!, /`arena`/);
	assert.match(
		settings("verifier", o, null, extension).instructions!,
		/Follow the `verify` playbook[\s\S]+# Verify/i,
	);
	assert.ok(
		Array.isArray(
			settings("seat", o, null, extension, "architecture_seat_1").extensions,
		),
	);
	const reader = extension.tools?.find((tool) => tool.name === "read_design");
	assert.match(reader?.description ?? "", /former `design` tool/);
	assert.ok(!extension.tools?.some((tool) => tool.name === "design"));
	assert.ok(extension.tools?.some((tool) => tool.name === "steer"));
	for (const [role, allowed, model] of [
		["designer", true],
		["coordinator", true],
		["worker", true],
		["verifier", true],
		["seat", false, "architecture_seat_1"],
		["judge", false, "architecture_judge"],
		["challenger", false],
	] as const) {
		const { tools } = settings(role, o, null, extension, model);
		assert.ok(tools);
		assert.equal(
			"remove" in tools
				? !tools.remove.some((t) => t.name === "steer")
				: tools.some((t) => t.name === "steer"),
			role === "coordinator",
			role,
		);
		assert.equal(
			"remove" in tools
				? !tools.remove.some((tool) => tool.name === "read_design")
				: tools.some((tool) => tool.name === "read_design"),
			allowed,
			role,
		);
	}
	assert.match(
		settings("worker", o, null, extension).instructions!,
		/^You do one task in a larger build\. Before you start, read the approved design with `read_design`\. Your task is one part of it\./,
	);
});

test("read_design returns an empty draft only to a designer and rejects closed roles", async (t) => {
	const s = await setup(t);
	await s.run(call("ground", grounded), idle);
	await s.commit((tx) => configure(tx, s.root.id, { tools: { remove: [] } }));
	let steerError: string | undefined;
	await s.run(
		call("steer", { worker: "w1", text: "Keep the index." }),
		({ messages }) => {
			const result = messages.at(-1);
			if (result?.role === "toolResult" && result.isError)
				steerError = JSON.stringify(result.content);
			return idle;
		},
	);
	assert.match(steerError ?? "", /role cannot call steer/i);
	for (const [role, isError, text] of [
		["designer", false, "No saved design yet."],
		["judge", true, "This role cannot call read_design."],
		["coordinator", true, "No bound design yet."],
	] as const) {
		await s.commit(async (tx) => {
			(await tx.doc(SeatDoc, s.root.id)).role = role;
		});
		await s.run(call("read_design", {}), idle);
		const [result] = await toolResults(s, "read_design");
		assert.ok(result);
		assert.equal(result.isError, isError, JSON.stringify(result.content));
		assert.deepEqual(result.content, [{ type: "text", text }]);
	}
});

test("read_design refuses a fresh conversation without a project directory", async (t) => {
	const s = await setup(t, null);
	await s.run(call("read_design", {}), idle);
	const [result] = await toolResults(s, "read_design");
	assert.ok(result?.isError);
	assert.deepEqual(result.content, [
		{ type: "text", text: "This role cannot call read_design." },
	]);
});

test("the coordinator's instructions leave build planning to the coordinator", async (t) => {
	const s = await setup(t);
	const o = await s.commit((tx) => options.read(tx));
	const { instructions } = settings("coordinator", o, null, extension);
	assert.ok(instructions);
	assert.match(instructions, /The design binds what gets built/);
	assert.match(instructions, /The build plan is yours/);
	assert.match(instructions, /Builder details are guidance you may change/);
	assert.match(instructions, /Do not ask the owner about execution/);
	assert.match(instructions, /what you changed from the builder details/);
	for (const rule of [
		/one task through `assign`, `merge` and verification before you fan out/,
		/The goal, and the part of the design the task builds/,
		/paths the worker may change, and the paths it must not/,
		/relevant evidence/i,
		/evidence that proves the task done/,
		/actions the worker must not take/,
		/Name no other worker by its label/,
		/never ask one worker to pass something to another/,
		/Use `steer` to give a running worker new information about its own task/,
		/Give new work to a new worker with `assign`/,
		/Route a finding with action `design`/,
		/give the evidence for each claim/,
	])
		assert.match(instructions, rule);
	const assign = extension.tools!.find((tool) => tool.name === "assign");
	assert.match(
		assign!.description,
		/whole brief.*goal.*paths.*relevant evidence.*must not do/s,
	);
	await t.test("shows the default worker cap", () => {
		assert.match(instructions, /keep at most 10 workers running at once/);
	});
	await t.test("shows the configured worker cap", async () => {
		const config = { ...s.opts, max_workers: 3 };
		await s.commit((tx) => options.set(tx, config));
		const configured = await s.commit((tx) => options.read(tx));
		assert.match(
			settings("coordinator", configured, null, extension).instructions ?? "",
			/keep at most 3 workers running at once/,
		);
	});
});

test("the designer's instructions leave slice planning and estimates to the coordinator", async (t) => {
	const s = await setup(t);
	const o = await s.commit((tx) => options.read(tx));
	const { instructions } = settings("designer", o, null, extension);
	assert.match(
		instructions ?? "",
		/The coordinator owns the build plan, so do not plan slices or estimate size\./,
	);
});

test("an amendment uses the current revision, shows the change and retains private details", async (t) => {
	const s = await setup(t);
	await s.run(
		call("ground", grounded),
		call("propose", {
			document: "Keep the old title.\n\nUnrelated background.",
			details: "Private steps.",
		}),
	);
	const base = (await s.work())!.design.pending!.proposal;
	const first = await s.ask("design");
	await s.answer("design", "revise", [{ text: "Use the new title." }], idle);
	await s.run(call("read_design", {}), idle);
	const [read] = await toolResults(s, "read_design");
	assert.ok(read && !read.isError);
	const [block] = read.content;
	assert.ok(block?.type === "text");
	assert.ok(
		block.text.startsWith(`Revision ${base}\n\nUse the new title.\n\n`),
	);
	assert.match(
		block.text,
		/Keep the old title\.[\s\S]*Unrelated background\.[\s\S]*Private steps\./,
	);

	const edits = [{ before: "old title", after: "new title" }];
	await s.run(
		call("propose", { base: base + 1, edits }),
		call("propose", { base, edits: [{ before: "titleX", after: "titleY" }] }),
		idle,
	);
	const [badEdit, stale] = await toolResults(s, "propose");
	assert.ok(badEdit?.isError && stale?.isError);
	assert.match(
		JSON.stringify(stale.content),
		/Stale design revision.*`read_design`/,
	);
	assert.match(
		JSON.stringify(badEdit.content),
		/must match exactly once.*`read_design`/,
	);
	assert.equal((await s.work())!.asked.design, undefined);
	await s.run(call("propose", { base, edits }));
	const revised = await s.ask("design");
	assert.doesNotMatch(revised.text, /Before|After|Private steps/);
	await expectReviewPublication(s, revised, {
		body: "Keep the new title.\n\nUnrelated background.",
		number: 2,
		previous: reviewPair(first),
	});
	const docs = (await s.entries()).filter((e) => e.kind === "keel.document");
	assert.equal(docs.length, 2);
	assert.equal(
		(docs[0]!.data as { text: string }).text,
		"Keep the new title.\n\nUnrelated background.",
	);
	assert.equal(
		(docs[0]!.data as { details: string }).details,
		"Private steps.",
	);
});

test("quoted multiline context cannot become part of a complete UTF-16 review body", async (t) => {
	const s = await setup(t);
	const document =
		"\r\n## Same heading\r\n\r\n🌳 Blue.\n\n- Real list\n\nTail.  \r\n\t";
	const before = document.replace("Blue.", "Red.");
	await s.run(call("ground", grounded), call("propose", { document: before }));
	const prior = await s.ask("design");
	const start = prior.text.indexOf("🌳 Red.");
	const note = `## Same heading\r\n\r\n${document}\r- Context list\n\`\`\`md\nleft open\n`;
	await s.answer(
		"design",
		"revise",
		[
			{
				text: note,
				range: { start, end: start + "🌳 Red.".length },
			},
		],
		call("propose", {
			base: (await s.work())!.design.pending!.proposal,
			edits: [{ before: "Red.", after: "Blue." }],
		}),
	);
	const current = await s.ask("design");
	const prefix = [
		"# Export books · review 2",
		"> Guidance: playbook refactoring, chosen at Ground. The designer read no playbooks. Principles read: none.",
		"> Changes\n> Changed: Same heading",
		'> Owner notes\n> "🌳 Red.": ## Same heading\r\n> \r\n> \r\n> ## Same heading\r\n> \r\n> 🌳 Blue.\n> \n> - Real list\n> \n> Tail.  \r\n> \t\r> - Context list\n> ```md\n> left open\n> ',
	].join("\n\n");
	assert.equal(current.text, `${prefix}\n\n${document}`);
	await expectReviewPublication(s, current, {
		body: document,
		number: 2,
		previous: reviewPair(prior),
	});
});

for (const approved of [true, false]) {
	test(`the first upgraded review ${approved ? "links a proven legacy binding" : "omits unknown history then remembers its exact pair"}`, async (t) => {
		const s = await setup(t, await checkedRepo(t));
		await s.run(call("ground", grounded), idle);
		const oldText =
			"# Export books · review 1\n\nBefore\n\n🌳 Red.\n\nAfter\n\nBlue.";
		const { answer: answerTask } = await import("../src/agent.ts");
		const legacy = await s.commit(async (tx) => {
			const work = await tx.doc(WorkDoc, s.root.id);
			Reflect.deleteProperty(work, "designHead");
			const proposal = await tx.appendEntry(DocumentEntry, s.root.id, {
				data: { text: "## Palette\n\nBlue." },
			});
			const basis = await tx.appendEntry(BasisEntry, s.root.id, {
				data: { text: oldText },
			});
			const d = await request(tx, {
				subject: `keel:${s.root.id}:design`,
				conversation: s.root.id,
				title: "Export books · review 1",
				basis,
				choices: ["approve", "revise", "decline", "send to backlog"] as [
					string,
					...string[],
				],
				then: answerTask,
				requestedAt: 0,
			});
			work.lastReview = work.asked.design = d.id;
			work.design.pending = { at: "review", proposal: proposal.id };
			return d;
		});
		const start = oldText.indexOf("🌳 Red.");
		await s.answer(
			"design",
			approved ? "approve" : "revise",
			[
				{
					text: "Keep this shade.",
					range: { start, end: start + "🌳 Red.".length },
				},
			],
			idle,
		);
		const body = "## Palette\n\nShow blue in every view.";
		if (approved) await s.run(call("ground", grounded), idle);
		await s.run(call("propose", { document: body }));
		const current = await s.ask("design");
		assert.equal(current.title, "Export books · review 2");
		assert.ok(current.text.endsWith(body));
		assert.match(current.text, /> "🌳 Red\.": Keep this shade\./);
		await expectReviewPublication(
			s,
			current,
			approved ? { body, number: 2, previous: reviewPair(legacy) } : undefined,
		);
		assert.equal(
			(await s.commit((tx) => tx.entry(BasisEntry, legacy.basis)))?.data.text,
			oldText,
		);
		await s.run(call("propose", { document: body }));
		const next = await s.ask("design");
		assert.match(next.text, /> No changes\./);
		await expectReviewPublication(s, next, {
			body,
			number: 3,
			previous: reviewPair(current),
		});
		const stale = await fauxAnswer(s.store, current.id, {
			basis: current.basis,
			choice: "approve",
			annotations: [],
		});
		assert.ok(stale.kind === "refused" && stale.refusal.code === "not_open");
	});
}

test("question revisions and reopens consume display numbers but never start design history", async (t) => {
	const s = await setup(t);
	await s.run(
		call("ground", { ...grounded, route: "question" }),
		call("propose", { document: "CSV or TSV?" }),
	);
	await expectReviewPublication(s, await s.ask("design"));
	const body = "CSV or JSON?\n\nKeep the header?";
	const base = (await s.work())!.design.pending!.proposal;
	await s.answer(
		"design",
		"revise",
		[],
		call("propose", { base, edits: [{ before: "CSV or TSV?", after: body }] }),
	);
	const revised = await s.ask("design");
	assert.ok(revised.text.endsWith(body));
	assert.equal(revised.title, "Export books · decision 2");
	await expectReviewPublication(s, revised);
	await s.answer("design", "send to backlog");
	await s.run(call("unpark", { item: 1 }), idle);
	const reopened = await s.ask("design");
	assert.equal(reopened.title, "Export books · decision 3");
	assert.ok(reopened.text.endsWith(body));
	await expectReviewPublication(s, reopened);
	await s.answer(
		"design",
		"revise",
		[],
		call("ground", grounded),
		call("propose", { document: "Ship the export." }),
	);
	await expectReviewPublication(s, await s.ask("design"), {
		body: "Ship the export.",
		number: 4,
		previous: null,
	});
});

test("a direct binding and a cancellation decision leave the first review first", async (t) => {
	const s = await setup(t, await checkedRepo(t));
	await s.run(
		call("ground", {
			...grounded,
			route: "decide",
			reason: "Keep the current format.",
		}),
		call("propose", {
			document: "Export CSV.",
			details: "Keep this instruction for the build.",
		}),
	);
	assert.equal((await s.work())?.design.bindings.at(-1)?.decision, null);
	await s.run(call("request_cancel", { reason: "Consider stopping." }));
	await expectReviewPublication(s, await s.ask("cancel"));
	await s.answer("cancel", "continue");
	await s.run(
		call("ground", grounded),
		call("propose", { document: "Export CSV and TSV." }),
	);
	await expectReviewPublication(s, await s.ask("design"), {
		body: "Export CSV and TSV.",
		number: 1,
		previous: null,
	});
});

test("a question binding, declined amendment and scope take never replace the published predecessor", async (t) => {
	const s = await setup(t, await checkedRepo(t));
	await s.run(
		call("ground", grounded),
		call("propose", { document: "Keep export." }),
	);
	const first = await s.ask("design");
	await s.answer("design", "approve", [], idle);
	await s.run(
		call("ground", { ...grounded, route: "question" }),
		call("propose", { document: "Keep the header?" }),
	);
	const question = await s.ask("design");
	await expectReviewPublication(s, question);
	await s.answer("design", "approve", [], idle);
	await s.run(
		call("ground", grounded),
		call("propose", { document: "Add a table." }),
	);
	const amendment = await s.ask("design");
	await expectReviewPublication(s, amendment, {
		body: "Add a table.",
		number: 3,
		previous: reviewPair(first),
	});
	await s.answer("design", "decline", [], idle);
	await s.run(
		call("ground", grounded),
		call("propose", { document: "Add a list." }),
	);
	const reconsidered = await s.ask("design");
	await expectReviewPublication(s, reconsidered, {
		body: "Add a list.",
		number: 4,
		previous: reviewPair(amendment),
	});
	await s.run(
		call("file", { text: "Consider a count." }),
		call("route", { item: 1, action: "take", note: "Include the count." }),
		call("propose", { document: "Add a count." }),
	);
	assert.equal(
		(await s.commit((tx) => decision(tx, reconsidered.id)))?.status,
		"withdrawn",
	);
	await expectReviewPublication(s, await s.ask("design"), {
		body: "Add a count.",
		number: 5,
		previous: reviewPair(reconsidered),
	});
});

test("an answer awaiting continuation prevents both replacement and scope take", {
	timeout: 10000,
}, async (t) => {
	const queued = latch<void>(),
		release = latch<void>();
	const { answer: answerTask } = await import("../src/agent.ts");
	const task = answerTask.definition;
	const s = await setup(t, await checkedRepo(t), {
		...extension,
		tasks: extension.tasks!.map((reg) =>
			reg.definition.name !== task.name
				? reg
				: {
						definition: {
							...task,
							phases: {
								async run(...args: Parameters<typeof task.phases.run>) {
									queued.resolve();
									await release.promise;
									return task.phases.run(...args);
								},
							},
						},
					},
		),
	});
	await s.run(
		call("ground", grounded),
		call("file", { text: "New scope" }),
		call("propose", { document: "Bind this." }),
	);
	const original = await s.ask("design");
	try {
		assert.equal(
			(
				await fauxAnswer(s.store, original.id, {
					basis: original.basis,
					choice: "approve",
					annotations: [],
				})
			).kind,
			"answered",
		);
		await queued.promise;
		namingScript(
			s.provider,
			undefined,
			call("propose", { document: "Racing replacement" }),
			call("route", { item: 1, action: "take", note: "Racing take" }),
			idle,
		);
		await (
			await s.root.submit({ type: "input", content: "Continue" }, ctx)
		).wait(ctx);
		const [propose] = await toolResults(s, "propose");
		const [take] = await toolResults(s, "route");
		for (const result of [propose, take]) {
			assert.ok(result?.isError);
			assert.match(JSON.stringify(result.content), /owner.*answer/i);
		}
		assert.equal((await s.work())?.asked.design, original.id);
	} finally {
		release.resolve();
	}
	await s.settle();
	assert.equal((await s.work())?.design.bindings.at(-1)?.decision, original.id);
	assert.equal(
		(await s.entries()).filter((e) => e.kind === DocumentEntry.kind).length,
		1,
	);
});

test("Ground accepts feature and refuses an unknown playbook", async (t) => {
	const s = await setup(t);
	await s.run(
		call("ground", { ...grounded, playbook: "not-a-playbook" }),
		idle,
	);
	assert.match(
		JSON.stringify(await s.entries()),
		/Unknown playbook: not-a-playbook/,
	);
	assert.ok(!(await s.work())?.root);
	await s.run(call("ground", { ...grounded, playbook: "feature" }), idle);
	assert.equal((await s.work())?.design.playbook, "feature");
});

test("Ground requires a project directory", async (t) => {
	const s = await setup(t, null);
	await s.run(call("ground", grounded), idle);
	assert.ok(!(await s.work())?.root);
});

test("only the shell opens mutable work drafts and the machine imports only types", async () => {
	const dir = new URL("../src/", import.meta.url);
	for await (const file of glob("**/*.ts", { cwd: dir })) {
		const source = await readFile(new URL(file, dir), "utf8");
		if (file !== "shell.ts")
			assert.doesNotMatch(source, /\.doc\(\s*WorkDoc\b/, file);
		if (file === "machine.ts")
			assert.doesNotMatch(source, /^import(?! type )/m);
	}
});
