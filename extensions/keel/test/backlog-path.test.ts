import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { conversationName, decision, role } from "tau";
import { BACKGROUND_CONTEXT as ctx } from "tau/chord";
import {
	type ConversationId,
	type JsonObject,
	MemoryStorage,
} from "tau/durable";
import { fauxAnswer, fauxAssistantMessage, fauxToolCall } from "tau/testing";
import { itemAt } from "../src/backlog.ts";
import { entry, options } from "../src/extension.ts";
import { BasisEntry, ItemEntry, WorkDoc, type WorkId } from "../src/work.ts";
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
		inbox,
		reply,
		conversations,
	};
}

test("a recorded finding stays with its filer and build routing reaches the coordinator", async (t) => {
	const s = await setup(t);
	const b = await s.begin();
	await s.send(b.coordinator, "coordinator", file("Keep the page numbers"));
	const filings = (await s.entries(b.coordinator)).filter(
		(e) => e.kind === "keel.item",
	);
	assert.equal(filings.length, 1);
	assert.match(await s.inbox(s.desk), /coordinator.*Keep the page numbers/);
	assert.match(
		await s.inbox(s.desk),
		new RegExp(`entry ${filings[0]!.id} in #${b.coordinator}`),
	);
	await s.send(s.desk, "designer", route(1, "build", "Covered by Pages"));
	assert.match(
		await s.inbox(b.coordinator),
		/Keep the page numbers.*Covered by Pages/,
	);
	await s.send(s.desk, "designer", route(1, "drop"), file("Own finding"));
	assert.ok((await s.reply(s.desk, "route")).error);
	assert.doesNotMatch(await s.inbox(s.desk), /Own finding/);
	await s.send(b.coordinator, "coordinator", call("backlog"));
	assert.match(
		(await s.reply(b.coordinator, "backlog")).text,
		/Own finding.*Keep the page numbers/s,
	);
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
	for (const action of ["take", "split"]) {
		await s.send(other, "designer", ground, route(1, action));
		assert.ok((await s.reply(other, "route")).error);
	}
	await s.send(other, "designer", call("unpark", { item: 99 }));
	assert.ok((await s.reply(other, "unpark")).error);
	await s.send(other, "designer", call("unpark", { item: 1 }));
	const unpark = await s.opened("unpark", other);
	assert.equal(unpark.title, "Edit the book · start parked item 1?");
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
		`Started from parked item 1 at the owner's request, filed by the designer of "Edit the book" (#${s.desk}).`,
	);
	await s.send(spawned[0]!.id, "designer", call("request_cancel"));
	await s.answer(await s.opened("cancel", spawned[0]!.id), "cancel");
	await s.send(other, "designer", call("backlog"));
	assert.match((await s.reply(other, "backlog")).text, /parked/i);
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

test("split and closed-desk filing start separate ownerless work", async (t) => {
	const s = await setup(t);
	await s.send(
		s.desk,
		"designer",
		ground,
		file("Split subject"),
		route(1, "split"),
	);
	await s.send(s.desk, "designer", call("request_cancel"));
	await s.answer(await s.opened("cancel"), "cancel");
	await s.send(s.desk, "designer", file("After closure"));
	const spawned = (await s.conversations()).filter((c) => c.id !== s.desk);
	assert.equal(spawned.length, 2);
	assert.ok(spawned.every((c) => !c.owner && !c.parent));
	const inboxes = await Promise.all(spawned.map((c) => s.inbox(c.id)));
	for (const text of [/Split subject/, /After closure/])
		assert.equal(inboxes.filter((i) => text.test(i)).length, 1);
	assert.equal((await s.work()).delivery.at, "closed");
});

test("split work explains its origin at the start of every review and hand-over", async (t) => {
	const s = await setup(t);
	const b = await s.begin();
	await s.send(b.coordinator, "coordinator", file("A separate index"));
	await s.send(
		s.desk,
		"designer",
		route(
			1,
			"split",
			"The index stands alone. This second sentence is detail.",
		),
	);
	const spawned = (await s.conversations()).find(
		(c) => !c.owner && c.id !== s.desk && c.id !== b.coordinator,
	);
	assert.ok(spawned);
	await s.send(
		spawned.id,
		"designer",
		call("ground", {
			name: "Index the book",
			playbook: "refactoring",
			route: "precedent",
		}),
		call("propose", { document: "Make an index." }),
	);
	const origin = `From backlog item 1, filed by the coordinator of "Edit the book" (#${s.desk}) while building it. Split into its own design by that work's designer: The index stands alone.`;
	const first = await s.opened("design", spawned.id);
	assert.equal((await s.basis(first)).split("\n").filter(Boolean)[1], origin);
	s.responses("designer", call("propose", { document: "Make a short index." }));
	await s.answer(first, "revise");
	const revised = await s.opened("design", spawned.id);
	const text = await s.basis(revised);
	assert.equal(text.split("\n").filter(Boolean)[1], origin);
	assert.doesNotMatch(text, /entry:|\bDesign \d+|keel:\d+:/);
	s.responses("coordinator");
	await s.answer(revised, "approve");
	const { delivery } = await s.work(spawned.id);
	assert.ok(delivery.at === "build");
	await s.send(delivery.build.coordinator, "coordinator", call("backlog"));
	assert.ok(
		(await s.reply(delivery.build.coordinator, "backlog")).text.includes(
			`taken by "Index the book" (#${spawned.id})`,
		),
	);
	await s.send(
		delivery.build.coordinator,
		"coordinator",
		call("assign", { task: "Write the index" }),
	);
	const built = (await s.work(spawned.id)).delivery;
	assert.ok(built.at === "build");
	const tree = built.build.workers.w1!.worktree!;
	await writeFiles(tree.path, { book: "a short index\n" });
	git(tree.path, "commit", "-am", "index the book");
	s.responses("verifier", pass);
	await s.send(
		delivery.build.coordinator,
		"coordinator",
		call("merge", { worker: "w1" }),
	);
	s.responses("verifier", pass, pass);
	await s.send(
		delivery.build.coordinator,
		"coordinator",
		call("finish", { report: "The book now has an index." }),
	);
	const handover = await s.basis(await s.opened("handover", spawned.id));
	assert.equal(handover.split("\n").filter(Boolean)[1], origin);
	assert.doesNotMatch(handover, /entry:|\bDesign \d+|keel:\d+:/);
});

test("backlog pages newest first, excludes dropped items, and bounds text", async (t) => {
	const s = await setup(t);
	await s.send(
		s.desk,
		"designer",
		ground,
		file("A hidden needle"),
		route(1, "drop"),
		file("Z".repeat(6000) + " oldest NEEDLE"),
		...Array.from({ length: 20 }, (_, i) => file(`Needle item ${i + 1}`)),
	);
	await s.send(s.desk, "designer", call("backlog", { query: "nEeDlE" }));
	const page = (await s.reply(s.desk, "backlog")).text;
	assert.ok(page.indexOf("Needle item 20") < page.indexOf("Needle item 19"));
	assert.doesNotMatch(page, /oldest|hidden/);
	await s.send(
		s.desk,
		"designer",
		call("backlog", { query: "needle", before: 3 }),
	);
	const last = (await s.reply(s.desk, "backlog")).text;
	assert.match(last, /ZZZZ/);
	assert.ok(last.length < 1200);
	assert.doesNotMatch(last, /hidden|Needle item/);
});

test("a design change gates landing and hand-over accounts for the backlog before rejection", async (t) => {
	const s = await setup(t);
	const b = await s.begin();
	const coordinator = b.coordinator;
	const finish = call("finish", {
		report: "The first page is revised as agreed.",
	});
	const details = "Number the new pages before rebuilding the index.";
	s.responses(
		"worker",
		file("An unrelated worker finding. Do not repeat this background."),
	);
	await s.send(
		coordinator,
		"coordinator",
		call("assign", { task: "Edit page one" }),
	);
	assert.match(await s.inbox(s.desk), /worker.*An unrelated worker finding/);
	const tree = (await s.build()).workers.w1!.worktree!;
	await writeFiles(tree.path, { book: "revised first page\n" });
	git(tree.path, "commit", "-am", "edit the book");
	const propose = (document: string) => call("propose", { document });
	const first = (await s.work()).design.bindings.at(-1);
	await s.send(
		s.desk,
		"designer",
		route(1, "take"),
		ground,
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
	await s.send(coordinator, "coordinator", call("merge", { worker: "w1" }));
	assert.match(
		await s.inbox(s.desk),
		/verifier.*An unrelated verifier finding/,
	);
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
		await s.submit(s.desk, "designer", route(2, "build", "Still within Pages"));
		assert.equal((await s.work()).delivery.at, "build");
		assert.equal(git(s.root, "rev-parse", "trunk"), b.trunk);
	} finally {
		release.resolve();
	}
	await s.settle();
	assert.match(await s.inbox(coordinator), /Still within Pages/);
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
	assert.match(basis, /Item 5, filed by the designer .*: Loose binding · open/);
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
		{ status: "open" },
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
