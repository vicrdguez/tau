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
import { entry, options } from "../src/extension.ts";
import { WorkDoc } from "../src/work.ts";
import { buildStore } from "./fixtures/build-store.ts";
import { fixture, git, writeFiles } from "./repo/fixture.ts";

const idle = fauxAssistantMessage("Waiting.");
const call = (name: string, args: JsonObject = {}) =>
	fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
const ground = call("ground", {
	name: "Edit the book",
	playbook: "feature",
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
			{ id: "book", argv: ["test", "-f", "book"], timeoutMs: 5000 },
		]),
	});
	git(root, "add", ".keel");
	git(root, "commit", "-m", "pin checks");
	const { store, providers } = await buildStore(new MemoryStorage());
	const h = store.harness;
	t.after(() => h.close(ctx));
	await h.commit(
		(tx) =>
			options.set(
				tx,
				Object.fromEntries(
					Object.entries(providers).map(([role, p]) => [
						role,
						role + "/" + p.getModel().id,
					]),
				),
			),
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
	function responses(role: string, ...steps: Response[]) {
		providers[role]!.setResponses([...steps, idle, idle, idle, idle]);
	}
	async function settle() {
		for (;;) {
			const tasks = (await h.inspect(ctx)).tasks.filter(
				({ record }) => record.kind !== "keel.owner-watch",
			);
			if (!tasks.length) return;
			for (const { record } of tasks) {
				const {
					state: { outcome },
				} = await h.waitForTask(record.id, ctx);
				assert.notEqual(outcome.status, "faulted", JSON.stringify(outcome));
			}
		}
	}
	async function send(id: ConversationId, role: string, ...steps: Response[]) {
		responses(role, ...steps);
		await (
			await (await h.conversation(id, ctx))!.submit(
				{ type: "input", content: "Continue." },
				ctx,
			)
		).wait(ctx);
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
	async function answer(d: Awaited<ReturnType<typeof opened>>, choice: string) {
		assert.equal(
			(
				await fauxAnswer(store, d.id, {
					basis: d.basis,
					choice,
					annotations: [],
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
		responses,
		opened,
		answer,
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
		new RegExp(`entry:${b.coordinator}/${filings[0]!.id}`),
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
	await s.answer(await s.opened("unpark", other), "leave_parked");
	assert.equal((await s.conversations()).length, 2);
	await s.send(other, "designer", call("unpark", { item: 1 }));
	await s.send(s.desk, "designer", call("unpark", { item: 1 }));
	const race = await s.opened("unpark");
	s.responses(
		"designer",
		call("ground", {
			name: "Parked follow-up",
			playbook: "feature",
			route: "precedent",
		}),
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
	assert.equal(
		await conversationName(s.h, spawned[0]!.id, ctx),
		"Parked follow-up",
	);
	await s.send(spawned[0]!.id, "designer", call("request_cancel"));
	await s.answer(await s.opened("cancel", spawned[0]!.id), "cancel");
	await s.send(other, "designer", call("backlog"));
	assert.match((await s.reply(other, "backlog")).text, /parked/i);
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

test("a change under review blocks full verification without stopping a private merge", async (t) => {
	const s = await setup(t);
	const b = await s.begin();
	const coordinator = b.coordinator;
	s.responses("worker", file("An unrelated worker finding"));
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
		propose("# Pages\nKeep the first two pages."),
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
	await s.send(coordinator, "coordinator", call("finish"));
	assert.ok((await s.reply(coordinator, "finish")).error);
	assert.equal(git(s.root, "rev-parse", "trunk"), b.trunk);
	s.responses("coordinator");
	await s.answer(await s.opened("design"), "approve");
	assert.match(await s.inbox(coordinator), /Changed: Pages/);
	assert.match(await s.inbox(coordinator), /Keep the first two pages/);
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

	s.responses("verifier", pass);
	await s.send(coordinator, "coordinator", call("finish"));
	assert.equal((await s.work()).delivery.at, "land");
	s.responses("coordinator");
	await s.send(s.desk, "designer", route(2, "build", "Still within Pages"));
	assert.equal((await s.work()).delivery.at, "build");
	assert.match(await s.inbox(coordinator), /Still within Pages/);
	assert.equal(git(s.root, "rev-parse", "trunk"), b.trunk);
});
