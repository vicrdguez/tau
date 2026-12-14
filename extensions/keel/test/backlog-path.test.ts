import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import {
	conversationName,
	decision,
	eventLog,
	role,
	type WorkflowReader,
} from "tau";
import { type Context, BACKGROUND_CONTEXT as ctx } from "tau/chord";
import {
	type ConversationId,
	configure,
	defineDoc,
	type JsonObject,
	MemoryStorage,
} from "tau/durable";
import {
	type FauxResponseStep,
	fauxAnswer,
	fauxAssistantMessage,
	fauxToolCall,
} from "tau/testing";
import { itemAt } from "../src/backlog.ts";
import { entry, options } from "../src/extension.ts";
import { startFromReference, workflowView } from "../src/index.ts";
import {
	BasisEntry,
	InputEntry,
	ItemEntry,
	KeelEvent,
	SeatDoc,
	WorkDoc,
	type WorkId,
} from "../src/work.ts";
import { buildStore } from "./fixtures/build-store.ts";
import { type NamingResponse, namingScript } from "./fixtures/naming-model.ts";
import { fixture, git, writeFiles } from "./repo/fixture.ts";
import { latch } from "./toy.ts";

const idle = fauxAssistantMessage("Waiting.");
const call = (name: string, args: JsonObject = {}) =>
	fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
const ground = call("ground", {
	name: "Edit the book",
	playbook: "refactoring",
	route: "precedent",
});
const file = (text: string) => call("file", { text });
const route = (item: number, action: string, note = "A routing reason") =>
	call("route", { item, action, note });
const pass = call("verdict", { outcome: "pass", text: "Checked the book." });

async function setup(t: TestContext) {
	const { root } = await fixture(t);
	await writeFiles(root, {
		".keel/checks.json": JSON.stringify([
			{ id: "book", argv: ["sh", "-c", "test -f book"], timeoutMs: 5000 },
		]),
	});
	git(root, "add", ".keel");
	git(root, "commit", "-m", "pin checks");
	const { store, providers } = await buildStore(new MemoryStorage());
	const h = store.harness;
	const reader: WorkflowReader = {
		snapshot: h.snapshot.bind(h),
		entry: async (...args: unknown[]) => {
			const context = args.pop() as Context;
			return h.commit((tx) => Reflect.apply(tx.entry, tx, args), context);
		},
	};
	t.after(() => h.close(ctx));
	await h.commit(
		(tx) =>
			options.set(tx, {
				...Object.fromEntries(
					Object.entries(providers).map(([role, p]) => [
						role,
						role + "/" + p.getModel().id,
					]),
				),
				architecture_seat_1: "seat/one",
				architecture_seat_2: "seat/two",
				architecture_judge: "judge/model",
			}),
		ctx,
	);
	const agent = { ...(await h.commit(entry, ctx)), cwd: root };
	const newDesk = () =>
		h.commit((tx) => role(tx, agent, { kind: "ownerless" }), ctx);
	const desk = (await h.root(ctx, { agent })).id;
	const readConversations = () =>
		h.commit(async (tx) => (await tx.scanConversations({}, 100)).items, ctx);
	const nonWork = (await readConversations())
		.filter((c) => c.id !== desk)
		.map((c) => c.id);
	h.resume();
	type Response = Parameters<
		(typeof providers)[string]["setResponses"]
	>[0][number];
	function designerName(
		name: NamingResponse | undefined,
		...steps: Response[]
	) {
		namingScript(providers.designer!, name, ...steps, idle, idle, idle, idle);
	}
	function responses(role: string, ...steps: Response[]) {
		if (role === "designer") designerName(undefined, ...steps);
		else providers[role]!.setResponses([...steps, idle, idle, idle, idle]);
	}
	async function settle() {
		for (;;) {
			const { tasks } = await h.inspect(ctx);
			if (!tasks.length) return;
			for (const { record } of tasks) {
				const {
					state: { outcome },
				} = await h.waitForTask(record.id, ctx);
				assert.notEqual(outcome.status, "faulted", JSON.stringify(outcome));
			}
		}
	}
	async function submit(
		id: ConversationId,
		role: string,
		...steps: Response[]
	) {
		responses(role, ...steps);
		await (
			await (await h.conversation(id, ctx))!.submit(
				{ type: "input", content: "Continue." },
				ctx,
			)
		).wait(ctx);
	}
	async function send(id: ConversationId, role: string, ...steps: Response[]) {
		await submit(id, role, ...steps);
		await settle();
	}
	const work = async (id = desk) => (await h.snapshot(WorkDoc, id, ctx))!;
	async function build() {
		const { delivery } = await work();
		assert.ok("build" in delivery && delivery.build);
		return delivery.build;
	}
	async function opened(prefix: string, id = desk) {
		const asked = (await work(id)).asked;
		const key = Object.keys(asked).find((k) => k.startsWith(prefix));
		assert.ok(key, `Missing ${prefix} decision`);
		const d = await h.commit((tx) => decision(tx, asked[key]!), ctx);
		assert.ok(d?.status === "open");
		return d;
	}
	async function answer(
		d: Awaited<ReturnType<typeof opened>>,
		choice: string,
		note?: string,
	) {
		assert.equal(
			(
				await fauxAnswer(store, d.id, {
					basis: d.basis,
					choice,
					annotations: note ? [{ text: note }] : [],
				})
			).kind,
			"answered",
		);
		await settle();
	}
	async function begin() {
		responses("coordinator");
		await send(
			desk,
			"designer",
			ground,
			call("propose", { document: "# Pages\nKeep the first page." }),
		);
		await answer(await opened("design"), "approve");
		return build();
	}
	async function basis(d: Awaited<ReturnType<typeof opened>>) {
		return (await h.commit((tx) => tx.entry(BasisEntry, d.basis), ctx))!.data
			.text;
	}
	const entries = async (id: ConversationId) =>
		(await (await h.conversation(id, ctx))!.entries({}, 500, undefined, ctx))
			.items;
	const replyInputs = async (id: ConversationId) =>
		(await entries(id)).filter((e) => e.kind === InputEntry.kind && e.model);
	const inbox = async (id: ConversationId) =>
		JSON.stringify(
			(await entries(id))
				.filter((e) => e.kind === "keel.input")
				.map((e) => e.model),
		);
	async function reply(id: ConversationId, name: string) {
		const m = (await entries(id))
			.flatMap((e) => e.model ?? [])
			.find((m) => m.role === "toolResult" && m.toolName === name);
		assert.ok(m?.role === "toolResult", `Missing ${name} reply`);
		return {
			error: m.isError,
			text: m.content
				.flatMap((c) => (c.type === "text" ? [c.text] : []))
				.join(""),
		};
	}
	const conversations = async () =>
		(await readConversations()).filter((c) => !nonWork.includes(c.id));
	return {
		h,
		reader,
		root,
		desk,
		newDesk,
		work,
		build,
		begin,
		send,
		submit,
		settle,
		responses,
		designerName,
		opened,
		answer,
		basis,
		entries,
		replyInputs,
		inbox,
		reply,
		conversations,
	};
}

test("a reasoned build and a resolved finding reach handover without a new design", async (t) => {
	const s = await setup(t);
	s.responses("coordinator");
	await s.send(
		s.desk,
		"designer",
		call("ground", {
			name: "Edit the book",
			playbook: "feature",
			route: "decide",
			reason: "Use native pagination to avoid a custom layout.",
		}),
		call("principle", { name: "laziness-protocol" }),
		call("propose", {
			document:
				"Keep page breaks.\n\n## Principles that shaped this\n\n- `laziness-protocol` kept the native page counter.",
			details: "Check internal line wrapping.",
		}),
	);
	const b = await s.build();
	const { coordinator } = b;
	assert.equal((await s.work()).asked.design, undefined);
	await s.send(
		coordinator,
		"coordinator",
		file("Which header?"),
		route(1, "design", "Need a header choice."),
	);
	await s.send(
		s.desk,
		"designer",
		route(1, "apply", "Use the native header under the pagination rule."),
	);
	assert.match(await s.inbox(coordinator), /Use the native header/);
	assert.equal((await s.work()).design.bindings.length, 1);
	await s.send(coordinator, "coordinator", call("read_design"));
	assert.match(
		(await s.reply(coordinator, "read_design")).text,
		/Use the native header/,
	);
	await s.send(
		coordinator,
		"coordinator",
		call("assign", { task: "Change page one." }),
	);
	const tree = (await s.build()).workers.w1!.worktree!;
	await writeFiles(tree.path, { book: "Revised\n" });
	git(tree.path, "commit", "-am", "Edit");
	s.responses("verifier", pass);
	await s.send(coordinator, "coordinator", call("merge", { worker: "w1" }));
	await s.send(coordinator, "coordinator", call("status"));
	const status = (await s.reply(coordinator, "status")).text;
	assert.match(status, /w1.*merged/i);
	assert.match(status, /book/);
	s.responses("verifier", pass);
	await s.send(
		coordinator,
		"coordinator",
		call("finish", { report: "One page revised." }),
	);
	const review = await s.basis(await s.opened("handover"));
	assert.match(review, /Use native pagination/);
	assert.match(
		review,
		/## Principles that shaped this[\s\S]*kept the native page counter/,
	);
	assert.doesNotMatch(review, /internal line wrapping/);
	assert.match(review, /Use the native header/);
	assert.match(review, /pull request/i);
});

test("a focused question preserves prior requirements, private guidance and owner notes", async (t) => {
	const s = await setup(t);
	const b = await s.begin();
	const approved = (await s.work()).design.bindings.at(-1);
	for (const alternative of [
		{ route: "decide", reason: "Try something different" },
		{ route: "reference", reference: `git:${b.head}:book` },
	]) {
		await s.send(
			s.desk,
			"designer",
			call("ground", { name: "Edit", playbook: "feature", ...alternative }),
		);
		assert.equal((await s.reply(s.desk, "ground")).error, true);
		assert.deepEqual((await s.work()).design.bindings.at(-1), approved);
	}
	await s.send(
		s.desk,
		"designer",
		call("ground", {
			name: "Edit the book",
			playbook: "feature",
			route: "question",
		}),
		call("propose", {
			document: "Use a header instead of a footer?",
			details: "Review the print view.",
		}),
	);
	const d = await s.opened("design");
	const body = await s.basis(d);
	assert.match(body, /Use a header/);
	assert.doesNotMatch(body, /Keep the first page|Review the print view/);
	const beforeApproval = await s.replyInputs(s.desk);
	await s.answer(d, "approve", "Keep the date.");
	assert.deepEqual(await s.replyInputs(s.desk), beforeApproval);
	assert.ok(
		(await s.replyInputs(b.coordinator)).every(
			(e) => !Object.hasOwn(e.data as object, "tauReplyTo"),
		),
	);
	await s.send(b.coordinator, "coordinator", call("read_design"));
	const contract = (await s.reply(b.coordinator, "read_design")).text;
	assert.match(contract, /Keep the first page/);
	assert.match(contract, /Keep the date/);
	assert.match(contract, /Use a header/);
	assert.doesNotMatch(contract, /Review the print view/);
});

test("a burst of worker findings reaches only the coordinator and stays with its filer", async (t) => {
	const s = await setup(t);
	const { coordinator } = await s.begin();
	const before = await s.inbox(s.desk);
	const findings = Array.from(
		{ length: 8 },
		(_, i) => `Finding on page ${i + 1}.`,
	);
	s.responses("worker", ...findings.map(file));
	await s.send(
		coordinator,
		"coordinator",
		call("assign", { task: "Read the book" }),
	);
	const worker = (await s.build()).workers.w1!.conversation!;
	const filings = (await s.entries(worker)).filter(
		(e) => e.kind === "keel.item",
	);
	assert.equal(filings.length, findings.length);
	const inbox = await s.inbox(coordinator);
	for (const finding of findings) assert.ok(inbox.includes(finding), finding);
	assert.ok(inbox.includes(`entry ${filings[0]!.id} in #${worker}`));
	assert.equal(await s.inbox(s.desk), before);
});

test("the leads route their own findings and only the coordinator can escalate a build finding", async (t) => {
	const s = await setup(t);
	const { coordinator } = await s.begin();
	const before = await Promise.all([s.inbox(s.desk), s.inbox(coordinator)]);
	await s.send(
		coordinator,
		"coordinator",
		file("First"),
		file("Second"),
		file("Third"),
		file("Fourth"),
	);
	await s.send(s.desk, "designer", file("Designer finding"));
	assert.deepEqual(
		await Promise.all([s.inbox(s.desk), s.inbox(coordinator)]),
		before,
	);

	const refuse = async (
		id: ConversationId,
		lead: "coordinator" | "designer",
		item: number,
		action: string,
		reason?: RegExp,
	) => {
		await s.send(id, lead, route(item, action));
		const result = await s.reply(id, "route");
		assert.ok(result.error, result.text);
		if (reason) assert.match(result.text, reason);
	};
	await refuse(coordinator, "coordinator", 1, "take", /coordinator.*take/i);
	await refuse(s.desk, "designer", 1, "build", /designer.*build/i);
	await refuse(s.desk, "designer", 1, "design", /designer.*design/i);
	await refuse(s.desk, "designer", 1, "take", /coordinator/i);
	await refuse(s.desk, "designer", 5, "split");
	await refuse(coordinator, "coordinator", 5, "drop", /designer/i);
	await s.send(
		coordinator,
		"coordinator",
		route(1, "build", "Covered by Pages"),
	);
	assert.equal(await s.inbox(coordinator), before[1]);
	await s.send(
		coordinator,
		"coordinator",
		route(2, "park"),
		route(3, "drop"),
		route(4, "design", "The page order must change"),
	);
	assert.match(await s.inbox(s.desk), /Fourth.*The page order must change/);
	await refuse(coordinator, "coordinator", 4, "park", /designer/i);
	await s.send(s.desk, "designer", route(4, "park"), route(5, "drop"));
	await refuse(s.desk, "designer", 4, "take", /parked/i);
	await s.send(
		coordinator,
		"coordinator",
		file("Outdated claim"),
		route(6, "design"),
	);
	await s.send(s.desk, "designer", route(6, "drop"));
	await s.send(s.desk, "designer", call("backlog"));
	const backlog = (await s.reply(s.desk, "backlog")).text;
	assert.match(backlog, /parked · Item 2,/);
	assert.match(backlog, /parked · Item 4,/);
	assert.doesNotMatch(backlog, /Third|Designer finding|Outdated claim/);
});

test("only the owner can start a parked item, even from a different desk", async (t) => {
	const s = await setup(t);
	await s.send(
		s.desk,
		"designer",
		ground,
		file("Park this finding"),
		route(1, "park"),
	);
	const other = await s.newDesk();
	await s.send(other, "designer", call("unpark", { item: 99 }));
	assert.ok((await s.reply(other, "unpark")).error);
	await s.send(other, "designer", call("unpark", { item: 1 }));
	const unpark = await s.opened("unpark", other);
	assert.equal(unpark.title, "Work · start parked item 1?");
	const unparkText = await s.basis(unpark);
	assert.ok(
		unparkText.includes(
			`Item 1, filed by the designer of "Edit the book" (#${s.desk})`,
		),
	);
	assert.doesNotMatch(unparkText, /entry:|\bDesign \d+|keel:\d+:/);
	await s.answer(unpark, "leave_parked");
	assert.equal((await s.conversations()).length, 2);
	await s.send(other, "designer", call("unpark", { item: 1 }));
	await s.send(s.desk, "designer", call("unpark", { item: 1 }));
	const race = await s.opened("unpark");
	assert.equal(race.title, "Edit the book · start parked item 1?");
	let namingInput: unknown;
	s.designerName(
		(request) => {
			namingInput = request.messages.find((m) => m.role === "user")?.content;
			return fauxAssistantMessage("Resolve the parked finding");
		},
		call("backlog"),
		idle,
	);
	await s.answer(await s.opened("unpark", other), "start");
	await s.answer(race, "start");
	const spawned = (await s.conversations()).filter(
		(c) => c.id !== other && c.id !== s.desk,
	);
	assert.equal(spawned.length, 1);
	assert.equal(spawned[0]!.owner, undefined);
	assert.equal(spawned[0]!.parent, undefined);
	assert.match(await s.inbox(spawned[0]!.id), /Park this finding/);
	assert.ok(
		(await s.replyInputs(spawned[0]!.id)).every(
			(e) => !Object.hasOwn(e.data as object, "tauReplyTo"),
		),
	);
	assert.match(
		String(namingInput),
		/Ground a new work for this backlog item.*Park this finding/s,
	);
	assert.equal(
		await conversationName(s.h, spawned[0]!.id, ctx),
		"Resolve the parked finding",
	);
	await s.send(
		spawned[0]!.id,
		"designer",
		ground,
		call("propose", { document: "Keep the parked finding." }),
	);
	const design = await s.opened("design", spawned[0]!.id);
	assert.equal(design.title, "Resolve the parked finding · review 1");
	const review = await s.basis(design);
	assert.equal(
		review.split("\n").filter(Boolean)[1],
		`> Started from parked item 1 at the owner's request, filed by the designer of "Edit the book" (#${s.desk}).`,
	);
	await s.send(spawned[0]!.id, "designer", call("request_cancel"));
	await s.answer(await s.opened("cancel", spawned[0]!.id), "cancel");
	await s.send(other, "designer", call("backlog"));
	assert.match((await s.reply(other, "backlog")).text, /parked/i);
});

test("the public backlog view and the bound designer return the same live filing reference, but no saved design reference", {
	timeout: 10_000,
}, async (t) => {
	const s = await setup(t);
	// This harness has no host. Seed the session binding that the host normally writes.
	const binding = defineDoc<JsonObject>({
		kind: "tau.project",
		version: 1,
		scope: "session",
		initial: () => ({}),
		checkpointWhen: () => false,
	});
	await s.h.commit(async (tx) => {
		Object.assign(await tx.doc(binding), {
			project: "bound-books",
			workdir: s.root,
			extensions: ["keel"],
		});
	}, ctx);
	const full =
		"Start here.\n\n" + "x".repeat(6000) + "\n\nLast filing paragraph.";
	await s.send(s.desk, "designer", ground, file(full), route(1, "park"));
	const source = await s.newDesk();
	await s.send(
		source,
		"designer",
		ground,
		call("propose", {
			document: "Public saved review about margins.",
			details: "Private builder margin calculation.",
		}),
	);
	const review = await s.opened("design", source);
	await s.answer(review, "send to backlog", "Private deferral note.");
	await s.send(
		s.desk,
		"designer",
		file("Still open"),
		file("Dropped"),
		route(4, "drop"),
	);
	const filing = (await s.entries(s.desk)).find(
		(e) => e.kind === ItemEntry.kind && (e.data as { item: number }).item === 1,
	)!;
	const evidence = (filing.data as { evidence: number }).evidence;
	const key = `1:${filing.id}`;
	const page = await workflowView.page(s.reader, { limit: 1 }, ctx);
	assert.equal(page.items.length, 1);
	assert.match(page.items[0]!.summary, /open · Item 3.*Still open/s);
	assert.equal(page.items[0]!.startKey, undefined);
	assert.equal(page.next, "2");
	const oldest = await workflowView.page(
		s.reader,
		{ limit: 1, cursor: page.next },
		ctx,
	);
	assert.equal(oldest.next, undefined);
	assert.equal(oldest.items.length, 1);
	assert.equal(oldest.items[0]!.key, key);
	assert.equal(oldest.items[0]!.startKey, key);
	assert.match(oldest.items[0]!.summary, /parked.*Start here/s);
	assert.ok(oldest.items[0]!.summary.length <= 2000);
	assert.doesNotMatch(oldest.items[0]!.summary, /Last filing paragraph/);
	const detail = await workflowView.detail(s.reader, "1", ctx);
	assert.ok(detail);
	assert.ok(detail.text.includes(full));
	assert.match(
		detail.text,
		new RegExp(
			`entry ${filing.id} in #${s.desk}.*entry ${evidence} in #${s.desk}`,
		),
	);
	assert.equal(detail.startKey, key);
	assert.deepEqual(await workflowView.detail(s.reader, key, ctx), detail);
	assert.equal(
		await workflowView.detail(s.reader, `1:${filing.id + 1}`, ctx),
		undefined,
	);
	assert.equal(await workflowView.detail(s.reader, "40", ctx), undefined);
	assert.equal(
		(await workflowView.detail(s.reader, "4", ctx))?.startKey,
		undefined,
	);
	const start = (key: string) =>
		s.h.commit(
			(tx) =>
				startFromReference(
					tx,
					{
						reference: { project: "bound-books", workflow: "keel", key },
					},
					ctx,
				),
			ctx,
		);
	assert.equal((await start(key)).kind, "ready");
	const savedKeys = ["2", `2:${review.basis}`, `2:${filing.id}`];
	for (const key of savedKeys) {
		assert.equal(await workflowView.detail(s.reader, key, ctx), undefined);
		assert.equal((await start(key)).kind, "refused", key);
	}
	await s.send(s.desk, "designer", call("backlog"), call("read_design"));
	const reply = await s.reply(s.desk, "backlog");
	assert.equal(reply.error, false);
	assert.match(
		reply.text,
		new RegExp(
			`"project"\\s*:\\s*"bound-books".*"workflow"\\s*:\\s*"keel".*"key"\\s*:\\s*"${key}"`,
			"s",
		),
	);
	assert.equal(reply.text.match(/"project"/g)?.length, 1);
	assert.match(
		reply.text,
		new RegExp(
			`open · Item 3.*\\n\\nItem 2 · Saved design · Edit the book \\(#${source}\\)\\nPublic saved review about margins\\.\\n\\nparked · Item 1`,
			"s",
		),
	);
	assert.doesNotMatch(reply.text, /Private builder|Private deferral/);
	assert.match(
		(await s.reply(s.desk, "read_design")).text,
		/No saved design yet/,
	);

	await s.send(s.desk, "designer", call("unpark", { item: 2 }));
	const reopened = await s.opened("design", source);
	assert.notEqual(reopened.id, review.id);
	assert.equal(reopened.conversation, source);
	const basis = await s.basis(reopened);
	assert.match(basis, /Public saved review about margins/);
	assert.match(basis, /Private deferral note/);
	assert.doesNotMatch(basis, /Private builder margin calculation/);
	await s.answer(reopened, "send to backlog");
	for (const key of savedKeys) {
		assert.equal(await workflowView.detail(s.reader, key, ctx), undefined);
		assert.equal((await start(key)).kind, "refused", key);
	}
});

test("a reference start claims once in the creation commit and keeps normal designer lifecycle", async (t) => {
	const s = await setup(t);
	const text =
		"Fix the index.\n\n" + "x".repeat(4200) + "\nKeep the closing paragraph.";
	const prompt =
		"Preserve the printed page numbers.\nDo not add a new format.  ";
	await s.send(
		s.desk,
		"designer",
		ground,
		file(text),
		route(1, "park"),
		file("Still open"),
	);
	const filings = (await s.entries(s.desk)).filter(
		(e) => e.kind === ItemEntry.kind,
	);
	const first = filings.find((e) => (e.data as { item: number }).item === 1);
	const open = filings.find((e) => (e.data as { item: number }).item === 2);
	assert.ok(first && open);
	const { evidence } = first.data as { evidence: number };
	const key = `1:${first.id}`;
	const request = (key: string) => ({
		reference: { project: "books", workflow: "keel", key },
		prompt,
	});
	const at = 100;
	// Mirror the host contract: initialize, create and configure, then claim in that commit.
	const start = (key: string, rollback = false) =>
		s.h.commit(async (tx) => {
			const ready = await startFromReference(tx, request(key), ctx);
			if (ready.kind === "refused") return ready;
			const agent = await entry(tx);
			const { id } = await tx.createConversation({
				ownership: { kind: "ownerless" },
			});
			await configure(tx, id, { ...agent, cwd: s.root });
			assert.ok(ready.claim);
			await ready.claim(tx, { conversation: id, cwd: s.root, at });
			if (rollback) throw Error("roll back creation");
			return { kind: "ready" as const, id, prompt: ready.prompt };
		}, ctx);
	const claimEvents = () =>
		s.h.commit(
			async (tx) =>
				(
					await tx.scanEntries({ conversationId: await eventLog(tx) }, 100)
				).items.filter((e) => e.kind === KeelEvent.kind),
			ctx,
		);
	const before = await s.conversations();
	const eventsBefore = await claimEvents();
	for (const bad of [
		"1",
		"1:garbage",
		`01:${first.id}`,
		`1:${open.id}`,
		`30:${first.id}`,
		`2:${open.id}`,
	])
		assert.equal((await start(bad)).kind, "refused", bad);
	assert.equal(
		(await s.h.commit((tx) => startFromReference(tx, request(key), ctx), ctx))
			.kind,
		"ready",
	);
	assert.equal((await workflowView.detail(s.reader, key, ctx))?.startKey, key);
	await assert.rejects(start(key, true), /roll back creation/);
	assert.deepEqual(await s.conversations(), before);
	assert.deepEqual(await claimEvents(), eventsBefore);
	assert.equal((await workflowView.detail(s.reader, "1", ctx))?.startKey, key);

	const race = await Promise.all([start(key), start(key)]);
	assert.deepEqual(race.map((r) => r.kind).sort(), ["ready", "refused"]);
	const ready = race.find((r) => r.kind === "ready")!;
	assert.equal(
		ready.prompt,
		`Ground a new work for this backlog item.\n\nItem 1, filed by the designer of "Edit the book" (#${s.desk}) (entry ${first.id} in #${s.desk}; filed at entry ${evidence} in #${s.desk})\n${text}\n\nRequested context\n${prompt}`,
	);
	const { id } = ready;
	const created = (await s.conversations()).filter((c) => c.id !== s.desk);
	assert.equal(created.length, 1);
	assert.equal(created[0]!.id, id);
	assert.equal(created[0]!.owner, undefined);
	assert.equal(created[0]!.parent, undefined);
	const agent = await (await s.h.conversation(id, ctx))!.agent(ctx);
	assert.equal(agent.cwd, s.root);
	assert.equal(agent.model?.provider, "designer");
	assert.ok(agent.tools.some((tool) => tool.name === "ground"));
	const work = await s.work(id);
	assert.deepEqual(work.origin, { kind: "parked", item: 1 });
	assert.equal(work.root, s.root);
	assert.equal(work.started, at);
	assert.equal(work.design.reviewRequired, undefined);
	assert.deepEqual(work.asked, {});
	const seat = await s.h.snapshot(SeatDoc, id, ctx);
	assert.equal(seat?.work, id);
	assert.equal(seat.role, "designer");
	assert.equal(seat.stamp, 0);
	assert.equal((await s.entries(id)).filter((e) => e.model).length, 0);
	assert.equal((await s.h.inspect(ctx)).tasks.length, 0);
	const claims = (await claimEvents()).filter(
		(e) => !eventsBefore.some((b) => b.id === e.id),
	);
	assert.equal(claims.length, 1);
	assert.equal((claims[0]!.data as { at: number }).at, at);
	assert.match((claims[0]!.data as { text: string }).text, /item 1/i);
	assert.equal(
		(await workflowView.detail(s.reader, key, ctx))?.startKey,
		undefined,
	);
	assert.equal((await start(key)).kind, "refused");

	const deliver = async (
		result: typeof ready,
		...steps: FauxResponseStep[]
	) => {
		s.designerName(undefined, ...steps);
		const handle = (await s.h.conversation(result.id, ctx))!;
		await (
			await handle.submit({ type: "input", content: result.prompt }, ctx)
		).wait(ctx);
		await s.settle();
	};
	await deliver(ready, ground, call("request_cancel"));
	await s.answer(await s.opened("cancel", id), "cancel");
	assert.equal((await workflowView.detail(s.reader, "1", ctx))?.startKey, key);

	const retry = await start(key);
	assert.equal(retry.kind, "ready");
	await deliver(retry, ground, call("propose", { document: "Index plan." }));
	await s.answer(await s.opened("design", retry.id), "decline");
	assert.equal((await workflowView.detail(s.reader, "1", ctx))?.startKey, key);

	const complete = await start(key);
	assert.equal(complete.kind, "ready");
	s.responses("coordinator");
	await deliver(
		complete,
		call("ground", {
			name: "Index",
			playbook: "feature",
			route: "decide",
			reason: "Use the existing index.",
		}),
		call("propose", { document: "Keep the existing index." }),
	);
	const delivery = (await s.work(complete.id)).delivery;
	assert.equal(delivery.at, "build");
	const coordinator = delivery.build.coordinator;
	await s.send(
		coordinator,
		"coordinator",
		call("assign", { task: "Update the index." }),
	);
	const working = (await s.work(complete.id)).delivery;
	assert.equal(working.at, "build");
	const tree = working.build.workers.w1!.worktree!;
	await writeFiles(tree.path, { book: "Updated index\\n" });
	git(tree.path, "commit", "-am", "Update index");
	s.responses("verifier", pass);
	await s.send(coordinator, "coordinator", call("merge", { worker: "w1" }));
	s.responses("verifier", pass);
	await s.send(
		coordinator,
		"coordinator",
		call("finish", { report: "Updated index verified." }),
	);
	await s.answer(await s.opened("handover", complete.id), "accept");
	const done = await workflowView.detail(s.reader, key, ctx);
	assert.match(done!.text, /done/i);
	assert.equal(done!.startKey, undefined);
	assert.equal((await start(key)).kind, "refused");
});

test("declining the initial design parks its taken item", async (t) => {
	const s = await setup(t);
	await s.send(
		s.desk,
		"designer",
		ground,
		file("Index"),
		route(1, "take"),
		call("propose", { document: "Make an index." }),
	);
	await s.answer(await s.opened("design"), "decline");
	await s.send(s.desk, "designer", call("backlog"));
	assert.match((await s.reply(s.desk, "backlog")).text, /parked.*Index/s);
});

test("close parks open items and closed-desk filings without starting work", async (t) => {
	const s = await setup(t);
	await s.send(
		s.desk,
		"designer",
		ground,
		file("Left open"),
		call("request_cancel"),
	);
	await s.answer(await s.opened("cancel"), "cancel");
	await s.send(s.desk, "designer", file("After closure"));
	assert.equal((await s.conversations()).length, 1);
	assert.equal((await s.work()).delivery.at, "closed");
	await s.send(s.desk, "designer", call("backlog"));
	const backlog = (await s.reply(s.desk, "backlog")).text;
	assert.match(backlog, /parked · Item 1,[^\n]*\nLeft open/);
	assert.match(backlog, /parked · Item 2,[^\n]*\nAfter closure/);
});

test("a new designer can take a parked item at Ground but cannot bind it by reference", async (t) => {
	const s = await setup(t);
	await s.send(
		s.desk,
		"designer",
		ground,
		file("Make an index"),
		route(1, "park"),
		file("Still the first desk's finding"),
	);
	const other = await s.newDesk();
	await s.send(other, "designer", call("backlog"), route(1, "take"));
	assert.equal((await s.reply(other, "route")).error, false);
	const sha = git(s.root, "rev-parse", "HEAD");
	await s.send(
		other,
		"designer",
		call("ground", {
			name: "Index",
			playbook: "refactoring",
			route: "reference",
			reference: `git:${sha}:book`,
		}),
		route(2, "take"),
		call("propose", { document: "Make an index." }),
	);
	assert.match((await s.reply(other, "route")).text, /designer/i);
	assert.deepEqual((await s.work(other)).design.bindings, []);
	const review = await s.opened("design", other);
	assert.match(await s.basis(review), /Make an index\./);
	assert.equal((await s.conversations()).length, 2);
	await s.send(s.desk, "designer", call("backlog"));
	assert.match(
		(await s.reply(s.desk, "backlog")).text,
		/taken by "Index" .* · Item 1,/,
	);
});

test("backlog pages newest first, excludes dropped items, and bounds text", async (t) => {
	const s = await setup(t);
	await s.send(
		s.desk,
		"designer",
		ground,
		file("A hidden needle"),
		route(1, "drop"),
		file("X".repeat(6000) + " oldest NEEDLE finding"),
		call("propose", { document: "Z".repeat(6000) + " oldest NEEDLE design" }),
	);
	await s.answer(await s.opened("design"), "send to backlog");
	const other = await s.newDesk();
	await s.send(
		other,
		"designer",
		ground,
		...Array.from({ length: 20 }, (_, i) => file(`Needle item ${i + 1}`)),
	);
	await s.send(other, "designer", call("backlog", { query: "nEeDlE" }));
	const page = (await s.reply(other, "backlog")).text;
	assert.ok(page.indexOf("Needle item 20") < page.indexOf("Needle item 19"));
	assert.match(page, /Next page: before=4/);
	assert.doesNotMatch(page, /Saved design|oldest|hidden/);
	await s.send(
		other,
		"designer",
		call("backlog", { query: "needle", before: 4 }),
	);
	const last = (await s.reply(other, "backlog")).text;
	assert.match(
		last,
		/Item 3.*Saved design.*\nZ{400}…\n\nopen · Item 2.*\nX{400}…$/,
	);
	assert.doesNotMatch(last, /oldest|hidden|Needle item/);
});

test("a designer can reopen a save while building without altering the build or its amendment decision", async (t) => {
	const s = await setup(t);
	const saved = await s.newDesk();
	await s.send(
		saved,
		"designer",
		ground,
		call("propose", { document: "An independent design." }),
	);
	await s.answer(await s.opened("design", saved), "send to backlog");
	const build = await s.begin();
	await s.send(build.coordinator, "coordinator", call("unpark", { item: 1 }));
	const denied = (await s.entries(build.coordinator))
		.flatMap((e) => e.model ?? [])
		.find((m) => m.role === "toolResult" && m.toolName === "unpark");
	assert.ok(denied?.role === "toolResult" && denied.isError);
	assert.equal((await s.work(saved)).asked.design, undefined);
	await s.send(
		s.desk,
		"designer",
		ground,
		call("propose", { document: "Amend the design in progress." }),
	);
	const amendment = await s.opened("design");
	assert.deepEqual(amendment.choices, ["approve", "revise", "decline"]);
	const before = await s.work();
	await s.send(s.desk, "designer", call("unpark", { item: 1 }));
	assert.match(
		(await s.reply(s.desk, "unpark")).text,
		new RegExp(`reopened.*#${saved}`, "i"),
	);
	assert.deepEqual(await s.work(), before);
	assert.equal((await s.opened("design")).id, amendment.id);
	assert.equal((await s.opened("design", saved)).conversation, saved);
	assert.equal((await s.conversations()).length, 3);
});

test("a design change gates landing and hand-over accounts for the backlog before rejection", async (t) => {
	const s = await setup(t);
	const b = await s.begin();
	const coordinator = b.coordinator;
	const finish = call("finish", {
		report: "The first page is revised as agreed.",
	});
	const details = "Number the new pages before rebuilding the index.";
	const designerInbox = await s.inbox(s.desk);
	s.responses(
		"worker",
		file("An unrelated worker finding. Do not repeat this background."),
	);
	await s.send(
		coordinator,
		"coordinator",
		call("assign", { task: "Edit page one" }),
	);
	assert.equal(await s.inbox(s.desk), designerInbox);
	await s.send(
		coordinator,
		"coordinator",
		route(1, "design", "Two pages are needed"),
	);
	assert.match(
		await s.inbox(s.desk),
		/worker.*An unrelated worker finding.*Two pages are needed/,
	);
	const tree = (await s.build()).workers.w1!.worktree!;
	await writeFiles(tree.path, { book: "revised first page\n" });
	git(tree.path, "commit", "-am", "edit the book");
	const propose = (document: string) => call("propose", { document });
	const first = (await s.work()).design.bindings.at(-1);
	await s.send(
		s.desk,
		"designer",
		route(1, "take"),
		call("propose", {
			document: "# Pages\nKeep the first two pages.",
			details,
		}),
	);
	assert.deepEqual((await s.work()).design.bindings.at(-1), first);
	s.responses(
		"verifier",
		call("backlog"),
		file("An unrelated verifier finding"),
		pass,
	);
	const beforeMerge = await s.inbox(s.desk);
	await s.send(coordinator, "coordinator", call("merge", { worker: "w1" }));
	assert.match(
		await s.inbox(coordinator),
		/verifier.*An unrelated verifier finding/,
	);
	assert.equal(await s.inbox(s.desk), beforeMerge);
	assert.notEqual(git(s.root, "rev-parse", b.branch), b.head);
	await s.send(coordinator, "coordinator", finish);
	assert.ok((await s.reply(coordinator, "finish")).error);
	assert.equal(git(s.root, "rev-parse", "trunk"), b.trunk);
	s.responses("coordinator");
	await s.answer(
		await s.opened("design"),
		"approve",
		"Prefer the two-page alternative.",
	);
	assert.match(await s.inbox(coordinator), /Prefer the two-page alternative/);
	assert.match(await s.inbox(coordinator), /Changed: Pages/);
	assert.match(
		await s.inbox(coordinator),
		/Keep the first two pages.*Builder details.*Number the new pages/is,
	);
	const approved = (await s.work()).design.bindings.at(-1);
	assert.notDeepEqual(approved, first);
	await s.send(
		s.desk,
		"designer",
		ground,
		propose("# Pages\nRemove page one."),
	);
	await s.answer(await s.opened("design"), "decline");
	assert.deepEqual((await s.work()).design.bindings.at(-1), approved);
	assert.doesNotMatch(await s.inbox(coordinator), /Remove page one/);

	const other = (await s.newDesk()) as WorkId;
	await s.send(
		other,
		"designer",
		ground,
		file("Another book"),
		route(3, "take"),
	);
	await s.send(
		s.desk,
		"designer",
		file("New cover"),
		route(4, "park", "Wait for artwork"),
		file("Loose binding"),
	);
	const verifying = latch<void>();
	const release = latch<void>();
	s.responses("verifier", async () => {
		verifying.resolve();
		await release.promise;
		return pass;
	});
	await s.submit(coordinator, "coordinator", finish);
	await verifying.promise;
	try {
		assert.equal((await s.work()).delivery.at, "verify");
		await s.submit(
			coordinator,
			"coordinator",
			route(2, "build", "Still within Pages"),
		);
		assert.equal((await s.work()).delivery.at, "build");
		assert.equal(git(s.root, "rev-parse", "trunk"), b.trunk);
	} finally {
		release.resolve();
	}
	await s.settle();
	assert.doesNotMatch(await s.inbox(coordinator), /Still within Pages/);
	s.responses("verifier", pass);
	await s.send(coordinator, "coordinator", finish);
	const d = await s.opened("handover");
	const basis = await s.basis(d);
	assert.equal(d.title, "Edit the book · hand-over");
	assert.match(
		basis,
		/Design: approved in review 1\.\nDesign: approved in review 2, with your notes\./,
	);
	assert.match(basis, /Filed during this work/);
	assert.ok(
		basis.includes(
			`Item 1, filed by the worker of "Edit the book" (#${s.desk}): An unrelated worker finding. · taken by "Edit the book" (#${s.desk})`,
		),
	);
	assert.match(
		basis,
		/Item 2, filed by the verifier .*: An unrelated verifier finding · taken by/,
	);
	assert.match(basis, /Item 4, filed by the designer .*: New cover · parked/);
	assert.match(
		basis,
		/Item 5, filed by the designer .*: Loose binding · parked/,
	);
	assert.doesNotMatch(
		basis,
		/entry:|\bDesign \d+|keel:\d+:|Do not repeat|Still within Pages|Wait for artwork|Another book|Number the new pages/,
	);

	const before = (await s.conversations()).map((c) => c.id);
	const landed = git(s.root, "rev-parse", "trunk");
	s.responses("designer");
	await s.answer(d, "reject", "Fix the index.");
	assert.equal(git(s.root, "rev-parse", "trunk"), landed);
	const created = (await s.conversations()).filter(
		(c) => !before.includes(c.id),
	);
	assert.equal(created.length, 1);
	const next = created[0]!.id;
	assert.match(await s.inbox(next), /Fix the index/);
	const rows = await s.h.commit(
		async (tx) =>
			Promise.all(
				[1, 2, 3, 4, 5, 6, 7].map(async (n) => ({
					...(await itemAt(tx, n))?.routing,
				})),
			),
		ctx,
	);
	assert.deepEqual(rows, [
		{ status: "done", work: s.desk },
		{ status: "done", work: s.desk },
		{ status: "taken", work: other },
		{ status: "parked" },
		{ status: "parked" },
		{ status: "taken", work: next },
		{},
	]);
	const entry = (await s.h.commit(
		async (tx) => tx.entry(ItemEntry, (await itemAt(tx, 6))!.entry),
		ctx,
	))!;
	assert.equal(entry.data.item, 6);
	assert.equal(entry.data.from, s.desk);
	assert.equal(entry.data.role, "owner");
	assert.equal(entry.data.evidence, d.basis);
	for (const fact of [landed, `"Edit the book" (#${s.desk})`, "Fix the index."])
		assert.ok(entry.data.text.includes(fact), fact);
	assert.doesNotMatch(entry.data.text, /keel:\d+:/);
});
