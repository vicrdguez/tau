import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { conversationName, decision, setConversationName } from "tau";
import { BACKGROUND_CONTEXT as ctx } from "tau/chord";
import {
	Codemode,
	CodingTools,
	createRegistry,
	defineExtension,
	defineTool,
	type JsonObject,
	MemoryStorage,
	type Tx,
} from "tau/durable";
import { obj } from "tau/schema";
import {
	createModels,
	type FauxResponseStep,
	fauxAnswer,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	openStore,
} from "tau/testing";
import { entry, extension, options } from "../src/extension.ts";
import { ArenaEntry, DocumentEntry, SeatDoc, WorkDoc } from "../src/work.ts";
import { fixture } from "./repo/fixture.ts";
import { latch } from "./toy.ts";

const call = (name: string, args: JsonObject) =>
	fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
const ground = call("ground", {
	name: "Export books",
	playbook: "feature",
	route: "precedent",
});
const arena = call("arena", {
	kind: "architecture",
	task: "How should export start?",
	rubric: "Minimize steps.",
});
const idle = fauxAssistantMessage("Waiting.");
const fail = fauxAssistantMessage("", {
	stopReason: "error",
	errorMessage: "Invalid request",
});
const judgement = {
	base: "B",
	scores: [
		{ candidate: "A", score: 6 },
		{ candidate: "B", score: 8.5 },
	],
	report: "B needs fewer steps.",
};
const proposal = "# Export\n\nStart from the book menu.\n";
async function setup(t: TestContext, cwd = process.cwd()) {
	const registry = createRegistry();
	const extra = defineExtension({
		name: "memory-probe",
		tools: [
			defineTool({
				name: "memory_probe",
				description: "Read another desk",
				parameters: obj({}),
				async execute() {
					return {};
				},
			}),
		],
	});
	const web = defineExtension({
		name: "webkit",
		tools: [
			defineTool({
				name: "web_probe",
				description: "Search the web",
				parameters: obj({}),
				async execute() {
					return {};
				},
			}),
		],
	});
	for (const e of [Codemode, CodingTools, extension, extra, web])
		registry.install(e);
	const [designer, first, second, judge, challenger] = [
		"desk-test",
		"first-test",
		"second-test",
		"judge-test",
		"challenger-test",
	].map((provider) => fauxProvider({ provider })) as [
		ReturnType<typeof fauxProvider>,
		ReturnType<typeof fauxProvider>,
		ReturnType<typeof fauxProvider>,
		ReturnType<typeof fauxProvider>,
		ReturnType<typeof fauxProvider>,
	];
	const models = createModels();
	for (const p of [designer, first, second, judge, challenger])
		models.setProvider(p.provider);
	const choice = (p: typeof designer) => `${p.provider.id}/${p.getModel().id}`;
	const opts = {
		designer: choice(designer),
		coordinator: "desk-test/c",
		worker: "desk-test/w",
		verifier: "other/v",
		architecture_seat_1: choice(first),
		architecture_seat_2: choice(second),
		architecture_judge: choice(judge),
		explore_seat_1: choice(first),
		explore_seat_3: choice(second),
		challenger: choice(challenger),
	};
	const store = await openStore(new MemoryStorage(), { registry, models }, ctx);
	const h = store.harness;
	t.after(() => h.close(ctx));
	const commit = <T>(fn: (tx: Tx) => Promise<T>) => h.commit(fn, ctx);
	await commit((tx) => options.set(tx, opts));
	const root = await h.root(ctx, {
		agent: {
			...(await commit(entry)),
			cwd,
			extensions: { add: [extension, extra] },
		},
	});
	h.resume();
	const work = () => h.snapshot(WorkDoc, root.id, ctx);
	const transcript = async () =>
		JSON.stringify(
			(await root.entries({}, 200, undefined, ctx)).items.flatMap(
				(e) => e.model ?? [],
			),
		);
	const submit = (...steps: FauxResponseStep[]) => {
		designer.setResponses(steps);
		return root.submit({ type: "input", content: "Owner request" }, ctx);
	};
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
	async function review() {
		const workDoc = await work();
		const d =
			workDoc?.asked.design &&
			(await commit((tx) => decision(tx, workDoc.asked.design!)));
		assert.ok(d && d.status === "open");
		const basis = await commit((tx) => tx.entry(d.basis));
		return { ...d, text: (basis!.data as { text: string }).text };
	}
	return {
		h,
		store,
		first,
		second,
		judge,
		challenger,
		root,
		opts,
		commit,
		review,
		work,
		transcript,
		submit,
		settle,
	};
}

type ModelCall = Parameters<
	Extract<FauxResponseStep, (...args: never[]) => unknown>
>[0];
function closed(call: ModelCall, judge = false) {
	const names = call.messages.flatMap((m) =>
		m.role === "system" ? (m.toolsAdded?.map((t) => t.name) ?? []) : [],
	);
	for (const tool of [
		"read",
		"principle",
		"playbook",
		"web_probe",
		judge ? "judge" : "bash",
	])
		assert.ok(names.includes(tool), names.join(", "));
	for (const tool of [
		"memory_probe",
		"arena",
		"propose",
		"edit",
		"write",
		judge ? "bash" : "judge",
	])
		assert.ok(!names.includes(tool), names.join(", "));
}

const body = (call: ModelCall) =>
	call.messages
		.flatMap((m) =>
			m.role !== "user"
				? []
				: typeof m.content === "string"
					? [m.content]
					: m.content.flatMap((p) => (p.type === "text" ? [p.text] : [])),
		)
		.join("\n");

test("closed seats run in parallel and only lettered candidates reach the judge and its scorecard", {
	timeout: 5000,
}, async (t) => {
	const s = await setup(t);
	await s.commit((tx) => setConversationName(tx, s.root.id, "🌱".repeat(80)));
	const first = latch<void>(),
		second = latch<void>();
	s.first.setResponses([
		async (c) => {
			closed(c);
			first.resolve();
			await second.promise;
			return fauxAssistantMessage("Desktop actions");
		},
	]);
	s.second.setResponses([
		async (c) => {
			closed(c);
			second.resolve();
			await first.promise;
			return fauxAssistantMessage("Book menu");
		},
	]);
	s.judge.setResponses([
		(c) => {
			closed(c, true);
			const text = body(c);
			assert.match(text, /How should export start/);
			assert.match(text, /Minimize steps/);
			for (const answer of ["Desktop actions", "Book menu"])
				assert.match(text, new RegExp(`[AB][^A-Za-z]+${answer}`));
			assert.doesNotMatch(
				text,
				/first-test|second-test|seat_[123]|conversation/i,
			);
			return call("judge", {
				...judgement,
				scores: [
					{ candidate: "A", score: 6 },
					{ candidate: "A", score: 10 },
				],
			});
		},
		(c) => {
			assert.ok(c.messages.some((m) => m.role === "toolResult" && m.isError));
			return call("judge", judgement);
		},
	]);
	await s.submit(ground, arena, idle, idle);
	await s.settle();
	const agents = (await s.work())!.agents;
	assert.equal(agents.length, 3);
	for (const id of agents)
		assert.equal(
			(await s.commit((tx) => tx.conversation(id)))?.owner?.conversationId,
			s.root.id,
		);
	assert.deepEqual(
		(
			await Promise.all(agents.map((id) => conversationName(s.h, id, ctx)))
		).sort(),
		[
			`judge · ${"🌱".repeat(71)}…`,
			`seat 1 · ${"🌱".repeat(70)}…`,
			`seat 2 · ${"🌱".repeat(70)}…`,
		],
	);
	const seats = await Promise.all(
		agents.map((id) => s.h.snapshot(SeatDoc, id, ctx)),
	);
	assert.deepEqual(seats.find((x) => x?.role === "judge")?.judgement, {
		base: "B",
		scores: { A: 6, B: 8.5 },
		report: judgement.report,
	});
	const arenaState = (await s.work())!.design.arena;
	assert.ok(arenaState?.result);
	const result = await s.commit((tx) =>
		tx.entry(ArenaEntry, arenaState.result!),
	);
	assert.deepEqual(result?.data.judgement?.scores, { A: 6, B: 8.5 });
	assert.match(await s.transcript(), /B needs fewer steps/);
	assert.match(
		await s.transcript(),
		/first-test.*second-test|second-test.*first-test/,
	);
	assert.equal((await s.work())?.asked.design, undefined);

	let challenges = 0;
	s.challenger.setResponses([
		(c) => {
			challenges++;
			closed(c);
			assert.ok(body(c).includes(proposal));
			assert.match(body(c), /B needs fewer steps/);
			return fauxAssistantMessage("The book menu is hidden on mobile.");
		},
	]);
	await s.submit(call("propose", { document: proposal }), idle);
	await s.settle();
	const review = await s.review();
	assert.equal(
		await conversationName(s.h, (await s.work())!.agents.at(-1)!, ctx),
		`challenger · ${"🌱".repeat(66)}…`,
	);
	assert.match(
		review.text,
		/architecture.*designer.*first-test.*second-test.*pick B/i,
	);
	assert.ok(
		review.text.endsWith(
			`Challenger\nThe book menu is hidden on mobile.\n\n${proposal}`,
		),
	);
	assert.match(await s.transcript(), /The book menu is hidden on mobile/);
	const next = "# Export\nShow the menu on mobile.";
	await s.submit(call("propose", { document: next }));
	await s.settle();
	assert.ok((await s.review()).text.endsWith(next));
	assert.equal(challenges, 1);
});

for (const all of [false, true])
	test(all
		? "all dropouts prevent a review"
		: "a failed seat gets a new attempt and the surviving candidate is delivered without a judgement", {
		timeout: 5000,
	}, async (t) => {
		const s = await setup(t);
		let first = 0,
			second = 0;
		const firstRun = () => {
			first++;
			return all ? fail : fauxAssistantMessage("Only viable answer");
		};
		s.first.setResponses(all ? [firstRun, firstRun] : [firstRun]);
		s.second.setResponses([
			() => {
				second++;
				return fail;
			},
			() => {
				second++;
				return fail;
			},
		]);
		let judging = 0;
		s.judge.setResponses([
			(c) => {
				judging++;
				assert.match(body(c), /Only viable answer/);
				return fauxAssistantMessage("No scorecard.");
			},
		]);
		await s.submit(ground, arena, idle, idle);
		await s.settle();
		assert.equal(first, all ? 2 : 1);
		assert.equal(second, 2);
		assert.equal(judging, all ? 0 : 1);
		const records = await Promise.all(
			(await s.work())!.agents.map((id) =>
				s.commit((tx) => tx.conversation(id)),
			),
		);
		const owners = new Set(records.slice(0, 3).map((r) => r?.owner?.taskId));
		assert.equal(owners.size, 2);
		const text = await s.transcript();
		assert.match(text, /Invalid request/);
		if (!all) assert.match(text, /Only viable answer/);
		else {
			await s.submit(call("propose", { document: proposal }), idle);
			await s.settle();
			assert.equal((await s.work())?.asked.design, undefined);
			assert.match(await s.transcript(), /no candidate|no answer/i);
		}
	});

test("options enforce the required architecture roster and choosing judges, not seat provider diversity", async (t) => {
	const s = await setup(t);
	const { architecture_judge, architecture_seat_2, ...partial } = s.opts;
	for (const [value, reason] of [
		[{ ...partial, architecture_judge }, /two architecture seats/i],
		[{ ...partial, architecture_seat_2 }, /architecture_judge/],
		[
			{ ...s.opts, implementation_seat_1: "first-test/model" },
			/implementation_judge/,
		],
		[{ ...s.opts, base: "trunk" }, /Base and trunk must differ/],
	] as const) {
		await assert.rejects(
			s.commit((tx) => options.set(tx, value)),
			reason,
		);
	}
	await s.commit((tx) =>
		options.set(tx, {
			...s.opts,
			architecture_seat_2: "first-test/another",
		}),
	);
	assert.equal(
		(await s.commit((tx) => options.read(tx))).architecture_seat_2,
		"first-test/another",
	);
});

test("the arena tool refuses unconfigured kinds and incompatible inputs", async (t) => {
	const s = await setup(t);
	await s.submit(
		ground,
		call("arena", { kind: "interrogate", task: "Review." }),
		call("arena", { kind: "architecture", task: "Design." }),
		call("arena", {
			kind: "architecture",
			tasks: ["Design."],
			rubric: "Clarity",
		}),
		call("arena", { kind: "explore", task: "Trace.", rubric: "Clarity" }),
		call("arena", { kind: "explore", tasks: ["One", "Two", "Three"] }),
		idle,
	);
	await s.settle();
	const text = await s.transcript();
	for (const reason of [
		/interrogate_seat_1.*interrogate_seat_2.*interrogate_seat_3/,
		/require.*task.*rubric/i,
		/do not take.*tasks/i,
		/do not take.*rubric/i,
		/2 configured seats/i,
	])
		assert.match(text, reason);
	assert.equal((await s.work())?.agents.length, 0);
});

test("gathering delivers separate answers without a judge and does not unlock a feature proposal", async (t) => {
	const s = await setup(t);
	await s.submit(ground, call("propose", { document: proposal }), idle);
	await s.settle();
	assert.match(await s.transcript(), /architecture arena.*before proposing/i);
	assert.equal((await s.work())?.asked.design, undefined);
	s.first.setResponses([
		(c) => {
			assert.match(body(c), /Trace the renderer/);
			assert.doesNotMatch(body(c), /Trace the store/);
			return fauxAssistantMessage("Found the rendering entry.");
		},
	]);
	s.second.setResponses([
		(c) => {
			assert.match(body(c), /Trace the store/);
			assert.doesNotMatch(body(c), /Trace the renderer/);
			return fauxAssistantMessage("Found the storage entry.");
		},
	]);
	await s.submit(
		call("arena", {
			kind: "explore",
			tasks: ["Trace the renderer", "Trace the store"],
		}),
		idle,
		idle,
	);
	await s.settle();
	await s.submit(call("propose", { document: proposal }), idle);
	await s.settle();
	const w = (await s.work())!;
	assert.equal(w.agents.length, 2);
	assert.equal(w.asked.design, undefined);
	assert.equal(w.design.arena, null);
	const item = await s.commit((tx) => tx.entry(ArenaEntry, w.arenas![0]!));
	assert.equal(item?.data.judgement, null);
	assert.deepEqual(
		item?.data.attempts.map((a) => a.answer),
		["Found the rendering entry.", "Found the storage entry."],
	);
	assert.match(
		await s.transcript(),
		/Found the rendering entry.*Found the storage entry/,
	);
	assert.doesNotMatch(await s.transcript(), /No judgement/);
});

test("an architecture arena can run on reference, on either side of switching the route", async (t) => {
	const { root } = await fixture(t);
	const s = await setup(t, root);
	const source = await s.commit((tx) =>
		tx.appendEntry(DocumentEntry, s.root.id, {
			data: { text: "Approved design." },
		}),
	);
	const reference = call("ground", {
		name: "Export books",
		playbook: "feature",
		route: "reference",
		reference: `entry:${s.root.id}/${source.id}`,
	});
	await s.submit(ground, idle);
	await s.settle();
	for (const before of [false, true]) {
		if (before) {
			await s.submit(reference, idle);
			await s.settle();
		}
		s.first.setResponses([fauxAssistantMessage("Desktop actions")]);
		s.second.setResponses([fauxAssistantMessage("Book menu")]);
		s.judge.setResponses([call("judge", judgement)]);
		await s.submit(arena, idle, idle);
		await s.settle();
		assert.equal((await s.work())?.arenas?.length, before ? 2 : 1);
	}
	await s.submit(call("propose", { document: proposal }));
	await s.settle();
	const w = (await s.work())!;
	assert.equal(w.design.bindings.at(-1)?.route, "reference");
	assert.equal(w.asked.design, undefined);
	assert.equal(w.agents.length, 6);
});

test("owner cancellation aborts both running seats and discards their late results", {
	timeout: 5000,
}, async (t) => {
	const s = await setup(t);
	const entered = [latch<void>(), latch<void>()];
	const aborted: number[] = [];
	for (const [i, p] of [s.first, s.second].entries()) {
		p.setResponses([
			(_, options) => {
				const signal = options?.signal;
				assert.ok(signal);
				entered[i]!.resolve();
				return new Promise((_, reject) =>
					signal.addEventListener(
						"abort",
						() => {
							aborted.push(i);
							reject(signal.reason);
						},
						{ once: true },
					),
				);
			},
		]);
	}
	await s.submit(ground, arena, idle);
	await Promise.all(entered.map((l) => l.promise));
	await (await s.submit(call("request_cancel", {}))).wait(ctx);
	const id = (await s.work())!.asked.cancel!;
	const d = await s.commit((tx) => decision(tx, id));
	assert.ok(d?.status === "open");
	await fauxAnswer(s.store, id, {
		choice: "cancel",
		basis: d.basis,
		annotations: [],
	});
	await s.settle();
	assert.deepEqual(aborted.sort(), [0, 1]);
	assert.equal((await s.work())?.delivery.at, "closed");
	assert.equal((await s.work())?.agents.length, 2);
	assert.deepEqual((await s.work())?.arenas, []);
});
