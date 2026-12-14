import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { conversationName, decision, setConversationName } from "tau";
import { BACKGROUND_CONTEXT as ctx } from "tau/chord";
import {
	createRegistry,
	defineExtension,
	defineTool,
	type JsonObject,
	MemoryStorage,
	type Tx,
} from "tau/durable";
import { obj } from "tau/schema";
import {
	builtInExtensions,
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
import { expectReviewPublication } from "./fixtures/design-review.ts";
import { checkedRepo } from "./fixtures/repo.ts";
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
	for (const e of [...builtInExtensions, extension, extra, web])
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
		interrogate_seat_1: choice(first),
		interrogate_seat_3: choice(second),
		explorer: choice(first),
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
		"design",
		"read_design",
		"edit",
		"write",
		judge ? "bash" : "judge",
	])
		assert.ok(!names.includes(tool), names.join(", "));
	return names;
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

test("the fresh designer sees the rendered opening and can read without adopting work", async (t) => {
	const s = await setup(t);
	await s.commit((tx) => setConversationName(tx, s.root.id, "Export books"));
	const workBefore = await s.work();
	const seatBefore = await s.h.snapshot(SeatDoc, s.root.id, ctx);
	let first: ModelCall | undefined;
	let read: ModelCall["messages"][number] | undefined;
	const run = await s.submit(
		(c) => {
			first = c;
			return call("read_design", {});
		},
		(c) => {
			read = c.messages.at(-1);
			return idle;
		},
	);
	const settled = await run.wait(ctx);
	await s.settle();
	const system = first?.messages.filter((m) => m.role === "system") ?? [];
	const sections = system.flatMap((m) => Object.values(m.sections ?? {}));
	const tools = system.flatMap((m) => m.toolsAdded ?? []);
	await t.test("rendered role instructions and tool offer", () => {
		const instructions = sections.find((s) =>
			s?.includes("## Choose who decides"),
		);
		assert.ok(instructions);
		assert.deepEqual(
			instructions.replace(/^<instructions>\n/, "").split("\n\n", 2),
			[
				"Develop the owner's ideas, even when they're tentative. Carry the work through to the outcome the rules below call for without waiting for the owner to ask again.",
				"## Choose who decides",
			],
		);
		assert.match(instructions, /To revise, read `read_design`/);
		assert.doesNotMatch(
			sections.join("\n"),
			/Use (?:design|read_design) before you start a task/,
		);
		assert.equal(tools.filter((tool) => tool.name === "read_design").length, 1);
		assert.ok(!tools.some((tool) => tool.name === "design"));
	});
	await t.test(
		"delegated design work gets an outcome, not just a reply",
		() => {
			const routing = sections
				.find((s) => s?.includes("## Choose who decides"))
				?.split("## Choose who decides")[1]
				?.split("\n## ")[0];
			assert.ok(routing);
			assert.doesNotMatch(
				routing,
				/answer directly|Only call `propose` for work the owner wants built/,
			);
			assert.match(routing, /chat reply alone[^\n]*`propose`/);
			assert.match(routing, /`precedent`[^\n]*without[^\n]*authoriz/);
			assert.match(
				routing,
				/no change[^\n]*rules out a proposal[^\n]*`request_cancel`[^\n]*findings/,
			);
			assert.match(routing, /discussion-only[^\n]*`ground`/);
		},
	);
	await t.test(
		"Ground guidance gives ordering and name behavior without routing rules",
		() => {
			const rules =
				sections.join("\n").match(/<rules>[\s\S]*?<\/rules>/)?.[0] ?? "";
			const guideline = rules
				.split("\n")
				.find((line) => line.includes("Use ground"));
			assert.match(guideline ?? "", /Use ground before you propose/);
			const ground = tools.find((tool) => tool.name === "ground");
			assert.match(
				ground?.description ?? "",
				/Use the supplied name only if the conversation has none/,
			);
			for (const route of ["reference", "decide", "question", "precedent"])
				assert.doesNotMatch(
					`${guideline}\n${ground?.description}`,
					new RegExp(`\\b${route}\\b`, "i"),
				);
		},
	);
	await t.test("empty read leaves the work and seat untouched", async () => {
		assert.ok(read?.role === "toolResult");
		assert.equal(read.toolName, "read_design");
		assert.equal(read.isError, false, JSON.stringify(read.content));
		assert.equal(settled.status, "done");
		assert.deepEqual(read.content, [
			{ type: "text", text: "No saved design yet." },
		]);
		assert.deepEqual(await s.work(), workBefore);
		assert.deepEqual(await s.h.snapshot(SeatDoc, s.root.id, ctx), seatBefore);
		const { items } = await s.root.entries({}, 200, undefined, ctx);
		assert.ok(
			!items.some((e) =>
				["keel.document", "keel.basis", "tau.decision.open"].includes(e.kind),
			),
		);
	});
});

test("closed seats run in parallel and only lettered candidates reach the judge and its scorecard", {
	timeout: 5000,
}, async (t) => {
	const cwd = await checkedRepo(t);
	await writeFile(join(cwd, "AGENTS.md"), "Respect the library catalog.\n");
	const s = await setup(t, cwd);
	const prompts: { prompt: string; judge: boolean; names: string[] }[] = [];
	const checkClosed = (c: ModelCall, judge = false) => {
		const names = closed(c, judge);
		const prompt = c.messages
			.flatMap((m) =>
				m.role === "system" ? Object.values(m.sections ?? {}) : [],
			)
			.join("\n\n");
		prompts.push({ prompt, judge, names });
	};
	await s.commit((tx) => setConversationName(tx, s.root.id, "🌱".repeat(80)));
	const first = latch<void>(),
		second = latch<void>();
	s.first.setResponses([
		async (c) => {
			checkClosed(c);
			first.resolve();
			await second.promise;
			return fauxAssistantMessage("Desktop actions");
		},
	]);
	s.second.setResponses([
		async (c) => {
			checkClosed(c);
			second.resolve();
			await first.promise;
			return fauxAssistantMessage("Book menu");
		},
	]);
	s.judge.setResponses([
		(c) => {
			checkClosed(c, true);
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
	const { agents, arenas } = (await s.work())!;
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
	const result = await s.commit((tx) => tx.entry(ArenaEntry, arenas![0]!));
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
			checkClosed(c);
			assert.ok(body(c).includes(proposal));
			assert.match(body(c), /B needs fewer steps/);
			return fauxAssistantMessage("The book menu is hidden on mobile.");
		},
	]);
	await s.submit(
		call("propose", { document: proposal, challenge: true }),
		idle,
	);
	await s.settle();
	assert.equal((await s.work())?.asked.design, undefined);
	assert.match(await s.transcript(), /The book menu is hidden on mobile/);
	const next = "# Export\nShow the menu on mobile.";
	await s.submit(
		call("propose", {
			document: next,
			resolution: "Moved the menu above the fold.",
		}),
	);
	await s.settle();
	const review = await s.review();
	assert.match(review.text, /Moved the menu above the fold/);
	assert.equal(
		await conversationName(s.h, (await s.work())!.agents.at(-1)!, ctx),
		`challenger · ${"🌱".repeat(66)}…`,
	);
	assert.match(
		review.text,
		/architecture.*designer.*first-test.*second-test.*pick B/i,
	);
	assert.ok(review.text.endsWith(next));
	assert.doesNotMatch(review.text, /The book menu is hidden on mobile/);
	assert.equal(challenges, 1);
	assert.equal(prompts.length, 4);
	for (const { prompt, judge, names } of prompts) {
		assert.ok(names.includes("codemode"), names.join(", "));
		assert.match(prompt, /^You are a coding assistant running inside Tau,/);
		assert.match(
			prompt,
			/<\/rules>[\s\S]*<agents-md>[\s\S]*Respect the library catalog\./,
		);
		if (judge) {
			assert.equal(
				prompt.match(/<tools>[\s\S]*?<\/tools>/)?.[0],
				`<tools>
- read: Read file contents
- judge: Score lettered candidates and recommend a base
- principle: Read a principle by name
- playbook: Read a playbook by name
- codemode: Run JavaScript that calls other tools
Additional tools may be available.
</tools>`,
			);
			assert.equal(
				prompt.match(/<rules>[\s\S]*?<\/rules>/)?.[0],
				`<rules>
- Use read to examine files instead of cat or sed.
- Use playbook and principle to read guidance from the keel-guidance index before you apply it.
- Use codemode to batch independent tool calls (Promise.allSettled), chain them, or filter large output, instead of many separate calls.
- Be concise in your responses
- Show file paths clearly when working with files
</rules>`,
			);
		}
	}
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
		if (!all) {
			assert.match(text, /Only viable answer/);
			const id = (await s.work())!.agents.at(-1)!;
			const judge = (await s.h.conversation(id, ctx))!;
			s.judge.setResponses([
				call("judge", {
					base: "A",
					scores: [{ candidate: "A", score: 10 }],
					report: "Late score.",
				}),
				idle,
			]);
			await judge.submit(
				{ type: "input", content: "Score the arena now." },
				ctx,
			);
			await s.settle();
			const entries = await judge.entries({}, 200, undefined, ctx);
			assert.match(
				JSON.stringify(entries.items),
				/judge no longer owns the arena/i,
			);
			assert.equal((await s.h.snapshot(SeatDoc, id, ctx))?.judgement, null);
		} else {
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
		await s.commit((tx) => options.set(tx, value));
		await assert.rejects(
			s.commit((tx) => options.read(tx)),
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

test("max_workers defaults to 10", async (t) => {
	const s = await setup(t);
	assert.partialDeepStrictEqual(await s.commit((tx) => options.read(tx)), {
		max_workers: 10,
	});
});

test("max_workers accepts 1 and rejects lower or fractional values", async (t) => {
	const s = await setup(t);
	for (const max_workers of [0, 1.5]) {
		const config = { ...s.opts, max_workers };
		await s.commit((tx) => options.set(tx, config));
		await assert.rejects(
			s.commit((tx) => options.read(tx)),
			/max_workers/,
		);
	}
	const config = { ...s.opts, max_workers: 1 };
	await s.commit((tx) => options.set(tx, config));
	assert.partialDeepStrictEqual(await s.commit((tx) => options.read(tx)), {
		max_workers: 1,
	});
});

test("the arena tool refuses unconfigured kinds and incompatible inputs", async (t) => {
	const s = await setup(t);
	const { explorer: _, ...unconfigured } = s.opts;
	await s.commit((tx) => options.set(tx, unconfigured));
	await s.submit(
		ground,
		call("arena", { kind: "explore", task: "Review." }),
		call("arena", { kind: "architecture", task: "Design." }),
		call("arena", {
			kind: "architecture",
			tasks: ["Design."],
			rubric: "Clarity",
		}),
		call("arena", { kind: "explore", task: "Trace.", rubric: "Clarity" }),
		call("arena", { kind: "explore", task: "Trace.", tasks: ["Trace."] }),
		call("arena", { kind: "interrogate", tasks: ["One", "Two", "Three"] }),
		idle,
	);
	await s.settle();
	const text = await s.transcript();
	for (const reason of [
		/configure.*explorer/i,
		/require.*task.*rubric/i,
		/do not take.*tasks/i,
		/do not take.*rubric/i,
		/either task or tasks, not both/i,
		/2 configured seats/i,
	])
		assert.match(text, reason);
	assert.equal((await s.work())?.agents.length, 0);
});

test("a designer can request a private challenge without an arena", async (t) => {
	const s = await setup(t);
	const details = "Private fallback setup.";
	s.challenger.setResponses([
		(c) => {
			closed(c);
			return fauxAssistantMessage("Explain the fallback.");
		},
	]);
	await s.submit(
		ground,
		call("propose", { document: proposal, details, challenge: true }),
		idle,
	);
	await s.settle();
	assert.equal((await s.work())?.asked.design, undefined);
	assert.match(
		await s.transcript(),
		/Private challenge\. No review has opened\. Read `read_design`/,
	);
	const base = (await s.work())!.design.pending!.proposal;
	await s.submit(call("read_design", {}), ({ messages }) => {
		const result = messages.at(-1);
		assert.ok(result?.role === "toolResult" && !result.isError);
		assert.equal(result.toolName, "read_design");
		const [block] = result.content;
		assert.ok(block?.type === "text");
		assert.ok(block.text.startsWith(`Revision ${base}\n\n`));
		for (const text of [proposal, details, "Explain the fallback."])
			assert.ok(block.text.includes(text), block.text);
		return call("propose", {
			base,
			resolution: "The existing action is the fallback.",
		});
	});
	await s.settle();
	const review = await s.review();
	assert.match(
		review.text,
		/> Challenge resolved\n> The existing action is the fallback\./,
	);
	assert.doesNotMatch(
		review.text,
		/Private fallback setup|Explain the fallback/,
	);
	assert.equal(review.title, "Export books · review 1");
	await expectReviewPublication(s, review, {
		body: proposal,
		number: 1,
		previous: null,
	});
});

test("gathering delivers separate answers without a judge and a feature can proceed without architecture", async (t) => {
	const s = await setup(t);
	await s.submit(ground, idle);
	await s.settle();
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
			kind: "interrogate",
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
	assert.ok(w.asked.design);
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

test("several design arenas can run together; every one informs a single challenge", {
	timeout: 5000,
}, async (t) => {
	const s = await setup(t);
	const arch = (task: string, rubric: string) =>
		call("arena", { kind: "architecture", task, rubric });
	const release = latch<void>();
	const fast = latch<void>();
	const entered = [latch<void>(), latch<void>()];
	const delivered = latch<void>();
	for (const [i, provider] of [s.first, s.second].entries()) {
		provider.setResponses([
			async () => {
				entered[i]!.resolve();
				await release.promise;
				return fauxAssistantMessage(`Navigation candidate ${i}.`);
			},
			async () => {
				await fast.promise;
				return fauxAssistantMessage(`Storage candidate ${i}.`);
			},
		]);
	}
	s.judge.setResponses([
		call("judge", { ...judgement, report: "Storage scorecard." }),
		call("judge", { ...judgement, report: "Navigation scorecard." }),
	]);
	try {
		await (
			await s.submit(
				ground,
				arch("Where to navigate?", "Discoverability"),
				idle,
			)
		).wait(ctx);
		await Promise.all(entered.map((step) => step.promise));
		await (
			await s.submit(arch("Where to store?", "Durability"), idle, (c) => {
				assert.match(body(c), /Storage scorecard/);
				delivered.resolve();
				return idle;
			})
		).wait(ctx);
		assert.equal((await s.transcript()).match(/Arena started/g)?.length, 2);
		fast.resolve();
		await delivered.promise;
		await (
			await s.submit(
				call("propose", { document: proposal }),
				ground,
				idle,
				idle,
			)
		).wait(ctx);
		assert.equal((await s.work())?.asked.design, undefined);
		assert.match(
			await s.transcript(),
			/Wait for the architecture arena before proposing/,
		);
		assert.match(await s.transcript(), /Ground needs an open design desk/);
	} finally {
		fast.resolve();
		release.resolve();
	}
	await s.settle();
	// Transcript entries are newest first; storage finished before navigation.
	assert.match(await s.transcript(), /Navigation scorecard.*Storage scorecard/);
	let challenges = 0;
	s.challenger.setResponses([
		(c) => {
			challenges++;
			const prompt = body(c);
			for (const part of [
				/Where to navigate\?.*Discoverability.*Navigation candidate 0.*Navigation candidate 1.*Navigation scorecard/s,
				/Where to store\?.*Durability.*Storage candidate 0.*Storage candidate 1.*Storage scorecard/s,
			])
				assert.match(prompt, part);
			assert.ok(prompt.includes(proposal));
			return fauxAssistantMessage("Both decisions need a fallback.");
		},
	]);
	await s.submit(
		call("propose", { document: proposal, challenge: true }),
		idle,
	);
	await s.settle();
	assert.equal((await s.work())?.asked.design, undefined);
	const next = "A revised export design.";
	await s.submit(
		call("propose", { document: next, resolution: "Added fallback actions." }),
		idle,
	);
	await s.settle();
	assert.ok((await s.review()).text.endsWith(next));
	assert.equal(challenges, 1);
});

test("explore fans out more than eight tasks on one model, retries only the failed job, and delivers both arenas", {
	timeout: 5000,
}, async (t) => {
	const s = await setup(t);
	const tasks = Array.from({ length: 10 }, (_, i) => `Explore angle ${i}.`);
	const allEntered = latch<void>();
	const release = latch<void>();
	const calls: number[] = [];
	const retryPrompts: string[] = [];
	const explore = async (c: ModelCall) => {
		const text = body(c);
		if (text.includes("Independent question.")) {
			await release.promise;
			return fauxAssistantMessage("Independent answer.");
		}
		const i = Number(/Explore angle (\d+)\./.exec(text)?.[1]);
		assert.ok(Number.isInteger(i));
		const retry = calls.includes(i);
		if (retry) retryPrompts.push(text);
		calls.push(i);
		if (calls.length === tasks.length) allEntered.resolve();
		await release.promise;
		return i === 3 && !retry ? fail : fauxAssistantMessage(`Answer #${i}.`);
	};
	s.first.setResponses(Array.from({ length: 12 }, () => explore));
	try {
		await (
			await s.submit(ground, call("arena", { kind: "explore", tasks }), idle)
		).wait(ctx);
		assert.match(await s.transcript(), /Arena started/);
		await allEntered.promise;
		await (
			await s.submit(
				call("arena", { kind: "explore", task: "Independent question." }),
				idle,
				idle,
				idle,
			)
		).wait(ctx);
		assert.equal((await s.transcript()).match(/Arena started/g)?.length, 2);
	} finally {
		release.resolve();
	}
	await s.settle();
	const w = (await s.work())!;
	assert.equal(retryPrompts.length, 1);
	assert.match(retryPrompts[0]!, /Explore angle 3\./);
	assert.match(retryPrompts[0]!, /Invalid request/);
	assert.equal(w.agents.length, 12);
	assert.equal(w.arenas?.length, 2);
	assert.deepEqual(
		calls.toSorted((a, b) => a - b),
		[0, 1, 2, 3, 3, 4, 5, 6, 7, 8, 9],
	);
	const recorded = await Promise.all(
		w.arenas!.map((id) => s.commit((tx) => tx.entry(ArenaEntry, id))),
	);
	const many = recorded.find(
		(item) => item && "tasks" in item.data.brief,
	)!.data;
	assert.equal(many.judgement, null);
	assert.equal(many.attempts.length, 11);
	assert.ok(many.attempts.every((a) => a.model === s.opts.explorer));
	assert.equal(new Set(many.attempts.map((a) => a.conversation)).size, 11);
	assert.deepEqual(
		many.attempts.flatMap((a) => a.answer ?? []),
		tasks.map((_, i) => `Answer #${i}.`),
	);
	const failed = many.attempts.find((a) => a.error);
	assert.match(failed?.error ?? "", /Invalid request/);
	assert.partialDeepStrictEqual(failed, { job: 4 });
	assert.partialDeepStrictEqual(
		many.attempts.find((a) => a.answer === "Answer #3."),
		{ job: 4 },
	);
	const transcript = await s.transcript();
	assert.match(transcript, /Independent answer/);
	assert.match(
		transcript,
		/Answer #0\..*Answer #1\..*Answer #2\..*Answer #3\..*Answer #4\..*Answer #5\..*Answer #6\..*Answer #7\..*Answer #8\..*Answer #9\./,
	);
});

test("an architecture arena can run on reference, on either side of switching the route", async (t) => {
	const root = await checkedRepo(t);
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
	assert.equal((await s.work())?.agents.length, 6);
	await s.submit(call("propose", { document: proposal }));
	await s.settle();
	const w = (await s.work())!;
	assert.equal(w.design.bindings.at(-1)?.route, "reference");
	assert.equal(w.asked.design, undefined);
});

test("the lead can replace a stalled comparison without closing the work", {
	timeout: 5000,
}, async (t) => {
	const s = await setup(t);
	const entered = latch<void>();
	const aborted = latch<void>();
	s.first.setResponses([
		(_, options) => {
			entered.resolve();
			return new Promise((resolve) =>
				options!.signal!.addEventListener(
					"abort",
					() => {
						aborted.resolve();
						resolve(fauxAssistantMessage("Obsolete reply."));
					},
					{ once: true },
				),
			);
		},
		fauxAssistantMessage("Current evidence."),
	]);
	await (
		await s.submit(
			ground,
			call("arena", { kind: "explore", task: "Read the old file." }),
			idle,
		)
	).wait(ctx);
	await entered.promise;
	await (
		await s.submit(
			call("arena", {
				kind: "explore",
				task: "Read the new file.",
				replace: true,
			}),
			idle,
			idle,
		)
	).wait(ctx);
	await aborted.promise;
	await s.settle();
	assert.equal((await s.work())?.arenas?.length, 1);
	assert.match(await s.transcript(), /Current evidence/);
	assert.doesNotMatch(await s.transcript(), /Obsolete reply/);
});

test("owner cancellation aborts every running arena; none can complete", {
	timeout: 5000,
}, async (t) => {
	const s = await setup(t);
	const entered = Array.from({ length: 3 }, () => latch<void>());
	const aborted: number[] = [];
	const hold =
		(i: number): FauxResponseStep =>
		(_, options) => {
			const signal = options?.signal;
			assert.ok(signal);
			entered[i]!.resolve();
			return new Promise((resolve) =>
				signal.addEventListener(
					"abort",
					() => {
						aborted.push(i);
						resolve(fauxAssistantMessage(`Late answer ${i}.`));
					},
					{ once: true },
				),
			);
		};
	s.first.setResponses([hold(0), hold(2)]);
	s.second.setResponses([hold(1)]);
	await (await s.submit(ground, arena, idle)).wait(ctx);
	await Promise.all(entered.slice(0, 2).map((l) => l.promise));
	await (
		await s.submit(
			call("arena", { kind: "explore", task: "A second question." }),
			idle,
		)
	).wait(ctx);
	assert.equal((await s.transcript()).match(/Arena started/g)?.length, 2);
	await entered[2]!.promise;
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
	assert.deepEqual(aborted.sort(), [0, 1, 2]);
	assert.equal((await s.work())?.delivery.at, "closed");
	assert.equal((await s.work())?.agents.length, 3);
	assert.deepEqual((await s.work())?.arenas, []);
	assert.doesNotMatch(await s.transcript(), /Late answer/);
});
