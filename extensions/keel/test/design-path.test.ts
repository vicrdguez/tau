import assert from "node:assert/strict";
import { glob, readFile, symlink } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { conversationName, decision, type Annotation } from "tau";
import { BACKGROUND_CONTEXT as ctx } from "tau/chord";
import {
	CodingTools,
	Codemode,
	createRegistry,
	MemoryStorage,
	type JsonObject,
	type ToolExecutionApi,
	type Tx,
} from "tau/durable";
import {
	createModels,
	fauxAnswer,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	openStore,
} from "tau/testing";
import { settings } from "../src/roles.ts";
import { entry, extension, options } from "../src/extension.ts";
import { WorkDoc, InputEntry, SeatDoc } from "../src/work.ts";
import { git, tempRepo } from "./fixtures/repo.ts";

const call = (name: string, args: JsonObject) =>
	fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
const grounded = {
	name: "Export books",
	playbook: "feature",
	route: "precedent",
};
const idle = fauxAssistantMessage("Waiting for the owner.");
async function setup(t: TestContext, cwd: string | null = process.cwd()) {
	const registry = createRegistry();
	for (const e of [Codemode, CodingTools, extension]) registry.install(e);
	const provider = fauxProvider(),
		models = createModels();
	models.setProvider(provider.provider);
	const store = await openStore(
		new MemoryStorage(),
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
	};
	await commit((tx) => options.set(tx, opts));
	const root = await h.root(ctx, { agent: { ...(await commit(entry)), cwd } });
	h.resume();
	const work = () => h.snapshot(WorkDoc, root.id, ctx);
	const entries = async () =>
		(await root.entries({}, 200, undefined, ctx)).items;
	async function settle() {
		for (;;) {
			const tasks = (await h.inspect(ctx)).tasks;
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
	async function run(...steps: Parameters<typeof provider.setResponses>[0]) {
		provider.setResponses(steps);
		await (
			await root.submit({ type: "input", content: "Owner request" }, ctx)
		).wait(ctx);
		await settle();
	}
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
		provider.setResponses(steps);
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
		ask,
		answer,
		settle,
		commit,
	};
}

test("the owner reviews changes and notes on the old basis, but binds the new proposal", async (t) => {
	const s = await setup(t);
	const first = "# Format\nCSV\n# Removed\nRetire this.",
		second = "# Format\nTSV\n# Added\nKeep the header.";
	await s.run(call("ground", grounded), call("propose", { document: first }));
	const d = await s.ask("design");
	assert.ok(d.text.endsWith(first));
	assert.equal(await conversationName(s.h, s.root.id, ctx), "Export books");
	const start = d.text.indexOf("CSV");
	await s.answer(
		"design",
		"revise",
		[{ text: "Use tabs", range: { start, end: start + 3 } }],
		call("propose", { document: second }),
	);
	const revised = await s.ask("design");
	for (const expected of [
		/changed[^\n]*Format/i,
		/removed[^\n]*Removed/i,
		/added[^\n]*Added/i,
		/CSV/,
		/Use tabs/,
	])
		assert.match(revised.text, expected);
	assert.ok(revised.text.endsWith(second));
	await s.answer("design", "approve");
	const w = await s.work();
	const docs = (await s.entries()).filter((e) => e.kind === "keel.document");
	assert.equal(docs.length, 2);
	assert.equal(w?.design.bindings[0]?.document, docs[0]?.id);
	assert.notEqual(w?.design.bindings[0]?.document, revised.basis);
	assert.deepEqual((await s.ask("stuck")).choices, ["retry", "cancel"]);
});

test("reading, question and cancellation answers keep the owner in charge", async (t) => {
	const s = await setup(t);
	await s.run(
		call("ground", {
			...grounded,
			route: "ambiguous",
			readings: ["Export files", "Print pages"],
		}),
		idle,
	);
	await s.answer("reading", "second", [], idle);
	assert.equal((await s.work())?.design.route, null);
	const tagged = async () =>
		JSON.stringify(
			(await s.entries())
				.filter((e) => e.kind === InputEntry.kind)
				.map((e) => e.model),
		);
	assert.match(await tagged(), /Print pages/);
	await s.run(
		call("ground", grounded),
		call("ask", { question: "Which format?", choices: ["CSV", "TSV"] }),
		idle,
	);
	await s.answer("question", "TSV", [{ text: "Keep tabs" }], idle);
	assert.match(await tagged(), /Keep tabs/);
	await s.run(call("unpark", { item: 9 }), idle);
	assert.deepEqual((await s.ask("unpark")).choices, ["start", "leave_parked"]);
	await s.answer("unpark", "leave_parked");
	await s.run(call("request_cancel", {}));
	await s.answer("cancel", "continue");
	assert.equal((await s.work())?.delivery.at, "unbuilt");
	await s.run(call("request_cancel", {}));
	await s.answer("cancel", "cancel");
	assert.equal((await s.work())?.delivery.at, "closed");
});

test("Ground resolves exact immutable references before adopting", async (t) => {
	const { root } = await tempRepo(t);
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
		ground(`git:${sha}:link`),
		ground(`git:${sha}:missing`),
		idle,
	);
	assert.ok(!(await s.work())?.root);
	await s.run(
		ground(`git:${sha}:book`),
		call("propose", { document: "The book format." }),
	);
	assert.equal((await s.work())?.design.bindings[0]?.route, "reference");
});

test("a delayed first execution uses the stamp at its assistant, and replay uses its receipt", async (t) => {
	const s = await setup(t);
	await s.run(
		call("ground", grounded),
		call("principle", { name: "model-the-domain" }),
		call("propose", { document: "First" }),
	);
	const tasks = await s.commit((tx) =>
		tx.scanTasks({ conversationId: s.root.id, kind: "pi.tool" }, 100),
	);
	const modelTask = (name: string) =>
		tasks.items.find((x) => JSON.stringify(x.input).includes(`\"${name}\"`))!;
	const publish = extension.tools!.find((t) => t.name === "propose")!;
	await s.answer("design", "revise", [], idle);
	const execute = (name: string) =>
		publish.execute(
			{ document: "Delayed" },
			{
				conversationId: s.root.id,
				taskId: modelTask(name).id,
				commit: s.commit,
				now: Date.now,
				snapshot: s.h.snapshot.bind(s.h),
			} as ToolExecutionApi,
			ctx,
		);
	const replay = await execute("propose");
	assert.ok("output" in replay && !replay.isError);
	const delayed = await execute("principle");
	assert.ok("output" in delayed && delayed.isError);
	assert.equal(
		(await s.entries()).filter((e) => e.kind === "keel.document").length,
		1,
	);
	assert.equal((await s.work())?.design.pending, null);
});

test("a delivery that cannot run opens a cause-specific stuck decision and retry redelivers the answer", async (t) => {
	const s = await setup(t);
	await s.run(
		call("ground", grounded),
		call("ask", { question: "Delimiter?", choices: ["tabs"] }),
		idle,
	);
	await s.commit((tx) =>
		options.set(tx, { ...s.opts, designer: "absent/unavailable" }),
	);
	await s.answer("question", "tabs", [{ text: "A unique owner note" }]);
	const stuck = await s.ask("stuck");
	assert.match(stuck.text, /model/i);
	assert.deepEqual(stuck.choices, ["retry", "cancel"]);
	await s.commit((tx) => options.set(tx, s.opts));
	await s.answer("stuck", "retry", [], idle);
	assert.deepEqual((await s.work())?.asked, {});
	assert.ok(
		(await s.entries()).filter((e) => e.kind === InputEntry.kind).length >= 2,
	);
});

test("stopping the adopted designer exposes retry and cancel", {
	timeout: 5000,
}, async (t) => {
	const s = await setup(t);
	const entered = Promise.withResolvers<void>();
	s.provider.setResponses([
		call("ground", grounded),
		async (_, opts) => {
			entered.resolve();
			await new Promise<void>((resolve) =>
				opts?.signal?.addEventListener("abort", () => resolve(), {
					once: true,
				}),
			);
			return idle;
		},
	]);
	await s.root.submit({ type: "input", content: "Design this" }, ctx);
	await entered.promise;
	await s.root.abort(ctx);
	await s.settle();
	assert.match((await s.ask("stuck")).text, /abort|stop/i);
});

test("an owner answer stranded behind a failed designer run is reported with its cause", {
	timeout: 5000,
}, async (t) => {
	const s = await setup(t);
	await s.run(
		call("ground", grounded),
		call("ask", { question: "A colour?", choices: ["blue"] }),
		idle,
	);
	const entered = Promise.withResolvers<void>(),
		release = Promise.withResolvers<void>();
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
	const d = await s.ask("question");
	await fauxAnswer(s.store, d.id, {
		basis: d.basis,
		choice: "blue",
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
	assert.match((await s.ask("stuck")).text, /queued|stranded/i);
});

test("open roles retain project extensions while closed seats cannot gain project tools", async (t) => {
	const s = await setup(t);
	const o = await s.commit((tx) => options.read(tx));
	const agent = settings("designer", o, null);
	assert.deepEqual(agent.extensions, { add: [extension] });
	assert.ok(agent.tools && "remove" in agent.tools);
	assert.ok(agent.tools.remove.some((t) => t.name === "edit"));
	assert.ok(!agent.tools.remove.some((t) => t.name === "ask"));
	assert.ok(
		Array.isArray(settings("seat", { ...o, seat_1: "p/m" }, null).extensions),
	);
});

test("Ground requires a project directory and independent providers", async (t) => {
	const s = await setup(t, null);
	await s.run(call("ground", grounded), idle);
	assert.ok(!(await s.work())?.root);
	for (const invalid of [
		{ verifier: "faux/v" },
		{ seat_1: "p/1", seat_2: "p/2" },
	])
		await assert.rejects(
			s.commit((tx) => options.set(tx, { ...s.opts, ...invalid })),
		);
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
