import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { conversationName, decision, eventLog, request } from "tau";
import { BACKGROUND_CONTEXT as ctx } from "tau/chord";
import {
	AgentDoc,
	type ConversationId,
	GenerationTask,
	hook,
	type JsonObject,
	LiveDoc,
	MemoryStorage,
	openNodeSqliteStorage,
} from "tau/durable";
import {
	type FauxResponseStep,
	fauxAnswer,
	fauxAssistantMessage,
	fauxToolCall,
	renameConversation,
} from "tau/testing";
import { itemAt } from "../src/backlog.ts";
import { entry, extension, options } from "../src/extension.ts";
import { buildStatus } from "../src/messages.ts";
import {
	ArenaEntry,
	BasisEntry,
	DocumentEntry,
	SeatDoc,
	WorkDoc,
	type WorkId,
} from "../src/work.ts";
import { buildStore } from "./fixtures/build-store.ts";
import { fixture, git, writeFiles } from "./repo/fixture.ts";
import { latch } from "./toy.ts";

const idle = fauxAssistantMessage("Waiting.");
const report = "The revised book is ready as designed. Nothing is left.";
const longDesign = "Private design text. ".repeat(1000).trim();
const longVerdict = "Private verifier evidence. ".repeat(2000).trim();
const details = "Preserve the index before moving page one.";
const call = (tool: string, args: JsonObject = {}) =>
	fauxAssistantMessage([fauxToolCall(tool, args)], { stopReason: "toolUse" });
type ModelMessage = Parameters<
	Extract<FauxResponseStep, (...args: never[]) => unknown>
>[0]["messages"][number];
function designText(result: ModelMessage | undefined) {
	assert.ok(result?.role === "toolResult");
	assert.equal(result.toolName, "read_design");
	const [block] = result.content;
	assert.ok(result.content.length === 1 && block?.type === "text");
	assert.equal(result.isError, false, block.text);
	return block.text;
}
const pass = call("verdict", {
	outcome: "pass",
	text: "I reviewed the detached tree.",
});
const failure = fauxAssistantMessage("", {
	stopReason: "error",
	errorMessage: "Invalid request",
});
async function setup(
	t: TestContext,
	manifest = true,
	sqlite = false,
	installed = extension,
) {
	const { root } = await fixture(t);
	const counter = join(root, "checks-run");
	const checks = [
		{
			id: "book-proof",
			argv: [
				"sh",
				"-c",
				'git rev-parse HEAD >> "$1"; cat book; test ! -f broken',
				"check",
				counter,
			],
			timeoutMs: 5000,
		},
	];
	async function policy() {
		await writeFiles(root, {
			".keel/checks.json": JSON.stringify(checks),
		});
		git(root, "add", ".keel");
		git(root, "commit", "-m", "set checks");
	}
	if (manifest) await policy();
	const file = join(root, ".git", "restart.sqlite");
	const { store, providers } = await buildStore(
		sqlite ? await openNodeSqliteStorage(file) : new MemoryStorage(),
		installed,
	);
	const h = store.harness;
	t.after(() => h.close(ctx));
	await h.commit(
		(tx) =>
			options.set(tx, {
				...Object.fromEntries(
					Object.entries(providers).map(([k, p]) => [
						k,
						k + "/" + p.getModel().id,
					]),
				),
				architecture_seat_1: "seat/one",
				architecture_seat_2: "seat/two",
				architecture_judge: "judge/model",
				explorer: "worker/" + providers.worker!.getModel().id,
				implementation_seat_1: "worker/" + providers.worker!.getModel().id,
				implementation_seat_2: "verifier/" + providers.verifier!.getModel().id,
				implementation_judge: "designer/" + providers.designer!.getModel().id,
			}),
		ctx,
	);
	const desk = await h.root(ctx, {
		agent: { ...(await h.commit(entry, ctx)), cwd: root },
	});
	h.resume();
	const work = async () => (await h.snapshot(WorkDoc, desk.id, ctx))!;
	async function settle({ waiting = false } = {}) {
		for (;;) {
			const { tasks } = await h.inspect(ctx);
			const active = tasks.filter(
				({ record }) => !waiting || record.state.status !== "sleeping",
			);
			if (!active.length) return;
			for (const { record } of active) {
				const {
					state: { outcome },
				} = await h.waitForTask(record.id, ctx);
				assert.notEqual(outcome.status, "faulted", JSON.stringify(outcome));
			}
		}
	}
	async function build() {
		const w = await work();
		assert.ok("build" in w.delivery && w.delivery.build, JSON.stringify(w));
		return w.delivery.build;
	}
	async function send(
		id: ConversationId,
		role: string,
		...steps: Parameters<(typeof providers)[string]["setResponses"]>[0]
	) {
		providers[role]!.setResponses(steps);
		return (await h.conversation(id, ctx))!.submit(
			{ type: "input", content: "Continue." },
			ctx,
		);
	}
	async function begin(
		reference = "git:" + git(root, "rev-parse", "HEAD") + ":book",
		proposal: JsonObject = { document: "Revise only the book." },
	) {
		providers.coordinator!.setResponses([idle]);
		await send(
			desk.id,
			"designer",
			call("ground", {
				name: "Revise the book",
				playbook: "feature",
				route: "reference",
				reference,
			}),
			call("propose", proposal),
			idle,
		);
		if (!manifest) {
			for (let i = 0; i < 250; i++) {
				const delivery = (await work())?.delivery;
				if (delivery?.at === "starting" && delivery.step === "checks") break;
				await setTimeout(20);
			}
			const { delivery } = await work();
			assert.ok(delivery.at === "starting" && delivery.step === "checks");
		}
		await settle({ waiting: !manifest });
	}
	async function coord(tool: string, args: JsonObject = {}, wait = true) {
		await send(
			(await build()).coordinator,
			"coordinator",
			call(tool, args),
			idle,
			idle,
			idle,
		);
		if (wait) await settle();
	}
	async function assign(task: string, worker?: string, report = idle) {
		providers.worker!.setResponses([report]);
		await coord("assign", { task, ...(worker && { worker }) });
		const w = (await build()).workers[worker ?? "w1"]!;
		assert.ok(w.worktree && w.conversation);
		return { tree: w.worktree, id: w.conversation };
	}
	async function inputTexts(id: ConversationId) {
		const handle = (await h.conversation(id, ctx))!;
		return (await handle.entries({}, 200, undefined, ctx)).items
			.flatMap((e) => (e.kind === "keel.input" ? (e.model ?? []) : []))
			.filter((m) => m.role === "user")
			.map((m) =>
				typeof m.content === "string"
					? m.content
					: m.content
							.flatMap((c) => (c.type === "text" ? [c.text] : []))
							.join(""),
			);
	}
	async function messages(id: ConversationId) {
		return (await inputTexts(id)).join("\n");
	}
	async function opened(key: string) {
		const w = await work();
		const id = Object.entries(w.asked).find(([k]) => k.startsWith(key))?.[1];
		assert.ok(id, JSON.stringify(w));
		const d = await h.commit((tx) => decision(tx, id), ctx);
		assert.ok(d?.status === "open");
		const basis = await h.commit((tx) => tx.entry(d.basis), ctx);
		return { d, text: (basis!.data as { text: string }).text };
	}
	async function choice(
		key: string,
		answer: string,
		note?: string,
		wait = true,
	) {
		const { d, text } = await opened(key);
		assert.equal(
			(
				await fauxAnswer(store, d.id, {
					basis: d.basis,
					choice: answer,
					annotations: note ? [{ text: note }] : [],
				})
			).kind,
			"answered",
		);
		if (wait) await settle();
		return text;
	}
	async function toolReplies(name: string, id = desk.id) {
		const handle = (await h.conversation(id, ctx))!;
		return (await handle.entries({}, 200, undefined, ctx)).items
			.flatMap((entry) => entry.model ?? [])
			.flatMap((m) =>
				m.role === "toolResult" && m.toolName === name
					? [
							{
								isError: m.isError,
								text: m.content
									.map((c) => (c.type === "text" ? c.text : ""))
									.join(""),
							},
						]
					: [],
			);
	}
	return {
		root,
		h,
		desk,
		counter,
		file,
		policy,
		providers,
		work,
		build,
		begin,
		assign,
		coord,
		settle,
		send,
		messages,
		toolReplies,
		inputTexts,
		opened,
		choice,
	};
}
type Scenario = Awaited<ReturnType<typeof setup>>;
async function holdRoles(
	t: TestContext,
	s: Scenario,
	coordinator: ConversationId,
	worker: ConversationId,
) {
	const release = latch<void>();
	t.signal.addEventListener("abort", () => release.resolve(), { once: true });
	const roles = await Promise.all(
		(
			[
				[coordinator, "coordinator"],
				[worker, "worker"],
			] as const
		).map(async ([id, role]) => {
			const entered = latch<AbortSignal>();
			const submission = await s.send(id, role, async (_, opts) => {
				assert.ok(opts?.signal);
				const signal = opts.signal;
				const aborted = latch<void>();
				signal.addEventListener("abort", () => aborted.resolve(), {
					once: true,
				});
				entered.resolve(signal);
				await Promise.race([release.promise, aborted.promise]);
				return fauxAssistantMessage(`${role} run completed normally.`);
			});
			return { signal: await entered.promise, submission };
		}),
	);
	return { roles, release: release.resolve };
}

for (const [message, inbox, supersedes] of [
	["worker report", /w1: The first task is complete/, false],
	["merge result", /Merge of w1:.*merged/, false],
	["new design binding", /Keep both pages/, true],
] as const) {
	test(`a ${message} ${supersedes ? "supersedes" : "does not supersede"} an in-flight coordinator assignment`, {
		timeout: 15000,
	}, async (t) => {
		let duringAssign: (() => Promise<void>) | undefined;
		const s = await setup(t, true, false, {
			...extension,
			tools: extension.tools!.map((tool) =>
				tool.name !== "assign"
					? tool
					: {
							...tool,
							async execute(args, api, ctx) {
								await duringAssign?.();
								return tool.execute(args, api, ctx);
							},
						},
			),
		});
		await s.begin();
		const { coordinator } = await s.build();
		const handle = (await s.h.conversation(coordinator, ctx))!;
		const release = latch<void>();
		t.signal.addEventListener("abort", () => release.resolve(), { once: true });

		if (message === "worker report") {
			s.providers.worker!.setResponses([
				async () => {
					await release.promise;
					return fauxAssistantMessage("The first task is complete.");
				},
				idle,
			]);
			await s.coord("assign", { task: "Edit page one" }, false);
		} else if (message === "merge result") {
			const { tree } = await s.assign("Edit page one");
			await writeFiles(tree.path, { book: "edited" });
			git(tree.path, "commit", "-am", "edit page one");
			s.providers.verifier!.setResponses([
				async () => {
					await release.promise;
					return pass;
				},
			]);
			await s.coord("merge", { worker: "w1" }, false);
		}
		await handle.waitForIdle(ctx);

		duringAssign = async () => {
			if (message === "new design binding") {
				await s.send(
					s.desk.id,
					"designer",
					call("ground", {
						name: "Revise the book",
						playbook: "feature",
						route: "reference",
						reference: "git:" + git(s.root, "rev-parse", "HEAD") + ":book",
					}),
					call("propose", { document: "Keep both pages." }),
				);
			} else release.resolve();
			for (let i = 0; ; i++) {
				const { submissions } = await s.h.inspect(ctx);
				if (
					submissions.some(
						(x) => x.conversationId === coordinator && x.status === "queued",
					)
				)
					return;
				assert.ok(i < 500, `${message} was not queued during assign`);
				await setTimeout(10);
			}
		};
		let read: ModelMessage | undefined;
		const assign = { task: "Edit page two" };
		await s.send(
			coordinator,
			"coordinator",
			supersedes
				? fauxAssistantMessage(
						[fauxToolCall("assign", assign), fauxToolCall("read_design", {})],
						{ stopReason: "toolUse" },
					)
				: call("assign", assign),
			({ messages }) => {
				read = messages.findLast(
					(m) => m.role === "toolResult" && m.toolName === "read_design",
				);
				return idle;
			},
			idle,
			idle,
		);
		await s.settle();
		assert.match(await s.messages(coordinator), inbox);
		const replies = await s.toolReplies("assign", coordinator);
		assert.equal(replies.length, supersedes ? 1 : 2);
		const errors = replies.filter((reply) => reply.isError);
		assert.equal(errors.length, supersedes ? 1 : 0, JSON.stringify(replies));
		if (supersedes) {
			assert.match(errors[0]!.text, /older situation/);
			assert.match(designText(read), /Keep both pages\./);
		}
		assert.deepEqual(
			Object.keys((await s.build()).workers),
			supersedes ? [] : ["w1", "w2"],
		);
	});
}

async function steerRunning(s: Scenario) {
	const { coordinator } = await s.build();
	await s.coord("steer", { worker: "w1", text: "Keep the footnote." }, false);
	await (await s.h.conversation(coordinator, ctx))!.waitForIdle(ctx);
	assert.deepEqual((await s.toolReplies("steer", coordinator))[0], {
		isError: false,
		text: "Steer queued. Keel tells you if it does not reach the worker.",
	});
}
async function queuedSteer(s: Scenario, worker: ConversationId) {
	for (let i = 0; i < 500; i++) {
		const submission = (await s.h.inspect(ctx)).submissions.find(
			(x) => x.conversationId === worker && x.status === "queued",
		);
		if (submission) return submission.id;
		await setTimeout(10);
	}
	assert.fail("No steer queued on the held worker.");
}
test("a steer during file preserves the finding and reaches the coordinator in one report", {
	timeout: 15000,
}, async (t) => {
	const entered = latch<void>(),
		release = latch<void>();
	const s = await setup(t, true, false, {
		...extension,
		tools: extension.tools!.map((tool) =>
			tool.name !== "file"
				? tool
				: {
						...tool,
						async execute(args, api, ctx) {
							entered.resolve();
							await release.promise;
							return tool.execute(args, api, ctx);
						},
					},
		),
	});
	await s.begin();
	const { coordinator } = await s.build();
	s.providers.worker!.setResponses([
		call("file", { text: "Index entry is missing." }),
		({ messages }) => {
			return fauxAssistantMessage(
				messages.some(
					(m) =>
						m.role === "user" &&
						JSON.stringify(m.content).includes("Keep the footnote."),
				)
					? "Kept the footnote."
					: "Missed the steer.",
			);
		},
	]);
	await s.coord("assign", { task: "Edit the book." }, false);
	await entered.promise;
	const worker = (await s.build()).workers.w1!.conversation!;
	try {
		await steerRunning(s);
		await queuedSteer(s, worker);
	} finally {
		release.resolve();
	}
	await s.settle();
	assert.equal((await s.toolReplies("file", worker))[0]?.isError, false);
	const inbox = await s.inputTexts(coordinator);
	assert.equal(
		inbox.filter((text) => text.includes("Index entry is missing.")).length,
		1,
	);
	assert.deepEqual(
		inbox.filter(
			(text) => text.includes("footnote") || /late answer/i.test(text),
		),
		["w1: Kept the footnote."],
	);
	assert.equal((await s.build()).workers.w1!.tasks.length, 1);
});
test("a steer that loses admission to idle never wakes the worker", {
	timeout: 15000,
}, async (t) => {
	const entered = latch<void>(),
		endRun = latch<void>(),
		release = latch<void>();
	const { message } = await import("../src/agent.ts");
	const task = message.definition;
	const s = await setup(t, true, false, {
		...extension,
		tasks: extension.tasks!.map((reg) =>
			reg.definition.name !== task.name
				? reg
				: {
						definition: {
							...task,
							phases: {
								...task.phases,
								async run(...args: Parameters<typeof task.phases.run>) {
									if ("steer" in args[0].input) await release.promise;
									return task.phases.run(...args);
								},
							},
						},
					},
		),
	});
	await s.begin();
	const { coordinator } = await s.build();
	s.providers.worker!.setResponses([
		async () => {
			entered.resolve();
			await endRun.promise;
			return fauxAssistantMessage("Finished the book.");
		},
	]);
	await s.coord("assign", { task: "Edit the book." }, false);
	await entered.promise;
	const worker = (await s.build()).workers.w1!.conversation!;
	try {
		await steerRunning(s);
		endRun.resolve();
		await (await s.h.conversation(worker, ctx))!.waitForIdle(ctx);
	} finally {
		endRun.resolve();
		release.resolve();
	}
	await s.settle();
	await s.coord("steer", { worker: "w1", text: "Too late." });
	const refused = (await s.toolReplies("steer", coordinator))[0]!;
	assert.ok(refused.isError && /assign/i.test(refused.text));
	assert.equal((await s.inputTexts(worker)).length, 1);
	const inbox = await s.inputTexts(coordinator);
	assert.equal(
		inbox.filter((text) => /not delivered/i.test(text) && /idle/i.test(text))
			.length,
		1,
	);
	assert.equal(
		inbox.filter((text) => text === "w1: Finished the book.").length,
		1,
	);
	assert.deepEqual((await s.work()).asked, {});
});
for (const late of ["answer", "failure"] as const) {
	test(`a steer queued during afterRun forwards the later ${late} without replacing the report`, {
		timeout: 15000,
	}, async (t) => {
		const held = latch<ConversationId>(),
			release = latch<void>(),
			second = latch<void>(),
			finish = latch<void>();
		let first = true;
		const s = await setup(t, true, false, {
			...extension,
			hooks: [
				...extension.hooks!,
				hook(GenerationTask, {
					async afterRun(_run, api, ctx) {
						if (
							first &&
							(await api.snapshot(SeatDoc, api.conversationId, ctx))?.role ===
								"worker"
						) {
							first = false;
							held.resolve(api.conversationId);
							await release.promise;
						}
						return undefined;
					},
				}),
			],
		});
		await s.begin();
		const { coordinator } = await s.build();
		const answer = fauxAssistantMessage("Same answer.");
		s.providers.worker!.setResponses([
			answer,
			async () => {
				second.resolve();
				await finish.promise;
				return late === "answer" ? answer : failure;
			},
		]);
		await s.coord("assign", { task: "Edit the book." }, false);
		const worker = await held.promise;
		const seat = await s.h.snapshot(SeatDoc, worker, ctx);
		const assignment = await s.h.commit(
			(tx) =>
				tx.submissionByRequest(
					worker,
					`keel:${s.desk.id}:input:${seat!.stamp}`,
				),
			ctx,
		);
		try {
			assert.ok(
				assignment?.status === "done" &&
					(await s.h.snapshot(LiveDoc, worker, ctx))?.run,
			);
			await steerRunning(s);
			const steer = await queuedSteer(s, worker);
			release.resolve();
			await second.promise;
			await s.coord("assign", { worker: "w1", task: "Another round." }, false);
			await (await s.h.conversation(coordinator, ctx))!.waitForIdle(ctx);
			assert.ok((await s.toolReplies("assign", coordinator))[0]?.isError);
			finish.resolve();
			await s.settle();
			const submitted = await s.h.commit((tx) => tx.submission(steer), ctx);
			if (late === "answer") {
				assert.equal(submitted?.status, "done");
				assert.notEqual(submitted?.answer, assignment.answer);
			}
		} finally {
			release.resolve();
			finish.resolve();
		}
		const inbox = await s.inputTexts(coordinator);
		assert.equal(inbox.filter((text) => text === "w1: Same answer.").length, 1);
		const notes = inbox.filter((text) => /late answer|no answer/i.test(text));
		assert.equal(notes.length, 1);
		assert.match(notes[0]!, /w1/);
		assert.match(
			notes[0]!,
			late === "answer" ? /Same answer\./ : /Invalid request/,
		);
		assert.equal((await s.build()).workers.w1!.report, "Same answer.");
	});
}
test("rework refuses a substituted or missing checkout", async (t) => {
	const s = await setup(t);
	await s.begin();
	const w = await s.assign("Edit the book.");
	git(w.tree.path, "switch", "-c", "other");
	await s.coord("assign", { worker: "w1", task: "Check the index." });
	await s.opened("stuck");
	assert.equal(git(w.tree.path, "branch", "--show-current"), "other");
	assert.equal((await s.build()).workers.w1!.conversation, null);
	git(s.root, "worktree", "unlock", w.tree.path);
	git(s.root, "worktree", "remove", w.tree.path);
	await s.choice("stuck", "retry");
	await s.opened("stuck");
	assert.equal((await s.build()).workers.w1!.conversation, null);
	assert.doesNotMatch(git(s.root, "worktree", "list"), /w1/);
});
test("the worker and coordinator receive guidance for their offered tools", async (t) => {
	const s = await setup(t);
	await s.begin();
	const systemPrompt = (messages: readonly ModelMessage[]) =>
		messages
			.flatMap((m) =>
				m.role === "system" ? Object.values(m.sections ?? {}) : [],
			)
			.join("\n\n");
	let worker = "";
	let coordinator = "";
	assert.ok(s.providers.worker);
	s.providers.worker.setResponses([
		({ messages }) => {
			worker = systemPrompt(messages);
			return idle;
		},
	]);
	await s.send(
		(await s.build()).coordinator,
		"coordinator",
		({ messages }) => {
			coordinator = systemPrompt(messages);
			return call("assign", { task: "Edit the book." });
		},
		idle,
		idle,
	);
	await s.settle();

	await t.test("worker", () => {
		assert.equal(
			worker.match(/<tools>[\s\S]*?<\/tools>/)?.[0],
			`<tools>
- read: Read file contents
- write: Create or overwrite files
- edit: Make precise file edits with exact text replacement, including multiple disjoint edits in one call
- bash: Execute bash commands (ls, grep, find, etc.)
- codemode: Run JavaScript that calls other tools
- read_design: Read the saved design and the owner's notes
- file: File a finding outside your task
- backlog: Search findings and saved design reviews
- principle: Read a principle by name
- playbook: Read a playbook by name
Additional tools may be available.
</tools>`,
		);
		assert.equal(
			worker.match(/<rules>[\s\S]*?<\/rules>/)?.[0],
			`<rules>
- Use bash for file operations like ls, rg, find
- Use read to examine files instead of cat or sed.
- Use write only for new files or complete rewrites.
- Use edit for targeted changes. Batch changes to one file in a single call.
- Each edits[].oldText must exactly and uniquely match the original file. Keep matches short and non-overlapping; merge nearby changes without including large unchanged regions.
- Use codemode to batch independent tool calls (Promise.allSettled), chain them, or filter large output, instead of many separate calls.
- Use file for anything outside your task instead of building it.
- Use playbook and principle to read guidance from the keel-guidance index before you apply it.
- Be concise in your responses
- Show file paths clearly when working with files
</rules>`,
		);
		assert.match(
			worker,
			/Before you start, read the approved design with `read_design`/,
		);
	});
	await t.test("coordinator", () => {
		const snippets = coordinator.match(/<tools>[\s\S]*?<\/tools>/)?.[0] ?? "";
		const rules = coordinator.match(/<rules>[\s\S]*?<\/rules>/)?.[0] ?? "";
		assert.match(snippets, /\n- read_design:/);
		assert.doesNotMatch(snippets, /\n- design:/);
		assert.match(
			coordinator,
			/Use `read_design` to read the binding requirements and owner notes/,
		);
		assert.doesNotMatch(
			rules,
			/Use (?:design|read_design) before you start a task/,
		);
		assert.match(
			snippets,
			/\n- assign: Start a worker on a task in a fresh conversation\n/,
		);
		assert.match(
			snippets,
			/\n- steer: Send new information to a running worker\n/,
		);
		assert.match(
			snippets,
			/\n- merge: Check, verify and merge a worker's branch into the build\n/,
		);
		assert.ok(
			rules.includes(
				"\n- Use assign for new work, or with worker for rework of that worker's unmerged task. Write a brief the worker can act on alone.\n",
			),
			rules,
		);
		assert.ok(
			rules.includes(
				"\n- Use steer only for new information about a running worker's current task. Give new work to a new worker with assign.\n",
			),
			rules,
		);
		assert.ok(
			rules.includes(
				"\n- Use merge after you read the worker's diff, not only its report.\n",
			),
			rules,
		);
	});
});

test("read_design follows a new binding without replacing the worker conversation", async (t) => {
	const s = await setup(t);
	const first = "Keep the first edition.";
	const revised =
		"Revise page two. Keep the index.\n".repeat(2100) +
		"Retain the final footnote.";
	const notes = "Use the spelling from the first edition.";
	await s.begin(undefined, { document: first, details });
	const worker = (await s.assign("Edit the book.")).id;
	let firstRead: ModelMessage | undefined;
	await s.send(worker, "worker", call("read_design"), ({ messages }) => {
		firstRead = messages.at(-1);
		return idle;
	});
	await s.settle();
	const original = designText(firstRead);
	assert.match(
		original,
		/settled by reference[\s\S]*Keep the first edition\.$/,
	);
	assert.doesNotMatch(original, /Builder details|Preserve the index before/);

	await s.send(
		s.desk.id,
		"designer",
		call("ground", {
			name: "Revise the book",
			playbook: "refactoring",
			route: "precedent",
		}),
		call("propose", { document: revised, details: "Private second plan." }),
	);
	await s.settle();
	s.providers.coordinator!.setResponses([idle]);
	await s.choice("design", "approve", notes);
	let secondRead: ModelMessage | undefined;
	await s.send(worker, "worker", call("read_design"), ({ messages }) => {
		secondRead = messages.at(-1);
		return idle;
	});
	await s.settle();
	const text = designText(secondRead);
	assert.equal(
		text.split("\n\n", 2).join("\n\n"),
		`Approved design for "Revise the book" (#${s.desk.id}), review 1 · playbook refactoring\n\n${notes}`,
	);
	assert.ok(
		text.endsWith(revised),
		"The worker must receive the entire revised design.",
	);
	assert.doesNotMatch(
		text,
		/Keep the first edition\.|Builder details|Private second plan/,
	);
});

test("background build roles outlive Stop and terminal creators, but cancellation stops them", {
	timeout: 15000,
}, async (t) => {
	const s = await setup(t);
	await s.begin();
	const { coordinator } = await s.build();
	const worker = (await s.assign("Edit the book")).id;
	// Begin and assign drained the harness. Rework and its coordinator delivery are new Keel runs.
	const delivered = latch<void>();
	let reportInput = "";
	s.providers.worker!.setResponses([
		fauxAssistantMessage("Rework verified the index."),
	]);
	await s.send(
		coordinator,
		"coordinator",
		call("assign", { task: "Recheck the index", worker: "w1" }),
		idle,
		(context) => {
			reportInput = JSON.stringify(context.messages.at(-1));
			delivered.resolve();
			return fauxAssistantMessage("Coordinator received the second report.");
		},
	);
	await delivered.promise;
	await s.settle();
	assert.match(reportInput, /Rework verified the index/);
	assert.equal(
		(await s.build()).workers.w1!.report,
		"Rework verified the index.",
	);
	const handle = (await s.h.conversation(coordinator, ctx))!;
	assert.match(
		JSON.stringify((await handle.context(ctx)).messages),
		/Coordinator received the second report/,
	);
	assert.ok(
		!Object.keys((await s.work()).asked).some((key) =>
			key.startsWith("stuck:"),
		),
	);
	for (const id of [coordinator, worker]) {
		const record = await s.h.commit((tx) => tx.conversation(id), ctx);
		assert.equal(record?.owner?.conversationId, s.desk.id);
		const creator = await s.h.getTask(record!.owner!.taskId, ctx);
		assert.equal(creator?.state.status, "terminal");
	}

	const stopped = await holdRoles(t, s, coordinator, worker);
	try {
		await s.desk.waitForIdle(ctx);
		await s.desk.abort(ctx); // The same ordinary abort used by the host's Stop.
		assert.ok(stopped.roles.every(({ signal }) => !signal.aborted));
		stopped.release();
		assert.deepEqual(
			await Promise.all(
				stopped.roles.map(
					async ({ submission }) => (await submission.wait(ctx)).status,
				),
			),
			["done", "done"],
		);
	} finally {
		stopped.release();
	}

	const reason = "The requested index may already be complete.";
	await s.send(s.desk.id, "designer", call("request_cancel", { reason }));
	await s.settle();
	assert.ok((await s.opened("cancel")).text.includes(reason));
	let resumed = false;
	s.providers.designer!.setResponses([
		() => {
			resumed = true;
			return idle;
		},
	]);
	const beforeContinue = (await s.work()).delivery;
	await s.choice("cancel", "continue", "Keep the build going.");
	assert.equal(resumed, false);
	assert.deepEqual((await s.work()).delivery, beforeContinue);

	const cancelling = await holdRoles(t, s, coordinator, worker);
	try {
		await s.send(s.desk.id, "designer", call("request_cancel"));
		await s.desk.waitForIdle(ctx);
		await s.choice("cancel", "cancel");
		assert.equal((await s.work()).delivery.at, "closed");
		assert.ok(cancelling.roles.every(({ signal }) => signal.aborted));
	} finally {
		cancelling.release();
	}
});

test("an outage collects failed coordinator deliveries in one stuck decision and retry resends them", {
	timeout: 15000,
}, async (t) => {
	const s = await setup(t);
	await s.begin();
	const { coordinator } = await s.build();
	const stuck = async () =>
		Object.keys((await s.work()).asked).filter((k) => k.startsWith("stuck:"));
	for (const [args, report] of [
		[{ task: "Edit the book" }, "Report one: the book is edited."],
		[
			{ task: "Recheck the index", worker: "w1" },
			"Report two: the index holds.",
		],
	] as const) {
		s.providers.worker!.setResponses([fauxAssistantMessage(report)]);
		await s.send(
			coordinator,
			"coordinator",
			call("assign", args),
			idle,
			failure,
		);
		await s.settle();
	}
	assert.equal((await stuck()).length, 1);
	const { text } = await s.opened("stuck");
	assert.match(text, /Invalid request/);
	assert.doesNotMatch(text, /Report (one|two)/);
	let resent = "";
	s.providers.coordinator!.setResponses([
		(context) => {
			resent = JSON.stringify(context.messages.at(-1));
			return idle;
		},
	]);
	await s.choice("stuck", "retry", "Reports from the outage.");
	assert.match(
		resent,
		/Report one[\s\S]*Report two[\s\S]*Reports from the outage/,
	);
	assert.deepEqual(await stuck(), []);
});

test("answering a legacy question leaves the work and coordinator inbox unchanged", async (t) => {
	const s = await setup(t);
	await s.begin();
	const { answer } = await import("../src/agent.ts");
	const key = "question:42";
	const choices: [string, ...string[]] = ["Keep", "Remove"];
	await s.h.commit(async (tx) => {
		const basis = await tx.appendEntry(BasisEntry, s.desk.id, {
			data: { text: "What should happen to the loose pages?" },
		});
		const d = await request(tx, {
			subject: `keel:${s.desk.id}:${key}`,
			conversation: s.desk.id,
			title: "Revise the book · question",
			basis,
			choices,
			then: answer,
			requestedAt: 1,
		});
		(await tx.doc(WorkDoc, s.desk.id)).asked[key] = d.id;
	}, ctx);
	const before = await s.work();
	const { coordinator } = await s.build();
	const inbox = await s.messages(coordinator);
	await s.choice(key, "Keep", "Keep the loose pages.");
	assert.deepEqual(await s.work(), before);
	assert.equal(await s.messages(coordinator), inbox);
});

const manifest = ".keel/checks.json";
const checks = [
	{ id: "lint", argv: ["true"], timeoutMs: 5000 },
	{ id: "test", argv: ["true"], timeoutMs: 5000 },
];
const checksFile = JSON.stringify(checks, null, 2) + "\n";
const upload = async (s: Scenario, file = checksFile) => {
	await s.send(s.desk.id, "designer", call("checks", { file }), idle);
	await s.settle();
};

test("the designer can add, but not replace, checks pinned for this build", async (t) => {
	const s = await setup(t);
	await s.send(
		s.desk.id,
		"designer",
		call("ground", { name: "Book", playbook: "feature", route: "precedent" }),
		idle,
	);
	await s.settle();
	assert.match(JSON.stringify(await s.toolReplies("ground")), /book-proof/);
	const extra = {
		id: "go",
		argv: ["sh", "-c", "test -f book"],
		timeoutMs: 5000,
	};
	await s.send(
		s.desk.id,
		"designer",
		call("checks", {
			file: JSON.stringify([{ ...extra, id: "book-proof" }]),
			extend: true,
		}),
		idle,
	);
	await s.settle();
	assert.match(
		(await s.toolReplies("checks"))[0]!.text,
		/override pinned check/,
	);
	await s.send(
		s.desk.id,
		"designer",
		call("checks", { file: JSON.stringify([extra]), extend: true }),
		call("propose", { document: "Build the book." }),
	);
	await s.settle();
	assert.match((await s.opened("design")).text, /go/);
	s.providers.coordinator!.setResponses([idle]);
	await s.choice("design", "approve");
	assert.deepEqual(
		(await s.build()).checks.map((c) => c.id),
		["book-proof", "go"],
	);
});

test("invalid JSON and invalid manifest format are refused without recording checks", async (t) => {
	const s = await setup(t, false);
	const before = await s.work();
	for (const [file, error] of [
		["invalid JSON", /checks.json:.*SyntaxError/],
		[JSON.stringify([checks[0], checks[0]]), /checks.json: duplicate id lint/],
	] as const) {
		await upload(s, file);
		const reply = (await s.toolReplies("checks"))[0];
		assert.ok(reply?.isError);
		assert.match(reply.text, error);
		assert.equal((await s.work())?.checksFile, before?.checksFile);
	}
	assert.equal(git(s.root, "branch", "--list", "trunk"), "");
});

test("Ground and a waiting build ask the designer for the manifest at the selected commit", async (t) => {
	const s = await setup(t, false);
	await s.policy();
	git(s.root, "switch", "-c", "trunk");
	git(s.root, "rm", manifest);
	git(s.root, "commit", "-m", "Remove policy from trunk");
	const trunk = git(s.root, "rev-parse", "trunk");
	git(s.root, "switch", "main"); // Present on base and in the checkout, but not on trunk.
	await s.begin();
	const missing = `${manifest} is missing from trunk at ${trunk.slice(0, 7)}.`;
	assert.ok(
		(await s.toolReplies("ground")).some(
			({ text }) =>
				text.includes(missing) &&
				/checks.*playbook|playbook.*checks/i.test(text),
		),
		missing,
	);
	assert.ok((await s.messages(s.desk.id)).includes(missing));
	assert.equal((await s.work()).delivery.at, "starting");
	assert.deepEqual((await s.work()).asked, {});
});

test("a submission resumes the waiting start, updating and pinning clean checked-out trunk without running checks", {
	timeout: 15000,
}, async (t) => {
	const s = await setup(t, false);
	git(s.root, "switch", "-c", "trunk");
	await writeFiles(s.root, { ".keel/notes.md": "Keep existing guidance.\n" });
	git(s.root, "add", ".keel");
	git(s.root, "commit", "-m", "Set guidance");
	const old = git(s.root, "rev-parse", "trunk");
	await s.begin();
	const spec = [{ id: "test", timeoutMs: 5000, argv: ["false"] }];
	const file = JSON.stringify(spec) + "\n";
	const procedures = (await s.work()).procedures;
	await upload(s, file);
	const trunk = git(s.root, "rev-parse", "trunk");
	const b = await s.build();
	assert.equal(b.repo.trunkHead, trunk);
	assert.equal(b.trunk, trunk);
	assert.equal(b.head, trunk);
	assert.equal(git(s.root, "rev-parse", b.branch), trunk);
	assert.deepEqual(b.checks, spec);
	assert.deepEqual((await s.work()).procedures, procedures);
	assert.equal(
		git(s.root, "show", "-s", "--format=%P%n%s", trunk),
		`${old}\nchore(keel): add project checks`,
	);
	assert.equal(git(s.root, "diff", "--name-only", old, trunk), manifest);
	assert.equal(await readFile(join(s.root, manifest), "utf8"), file);
	assert.equal(git(s.root, "status", "--porcelain"), "");

	await upload(s, checksFile);
	const reply = (await s.toolReplies("checks"))[0];
	assert.ok(reply?.isError);
	assert.match(reply.text, /build.*started/i);
	assert.equal((await s.work()).checksFile, file);
	assert.equal(git(s.root, "rev-parse", "trunk"), trunk);
});

test("checks are replaceable without Git changes until approval; review and hand-over report the file", async (t) => {
	const s = await setup(t, false);
	const base = git(s.root, "rev-parse", "main");
	await s.send(
		s.desk.id,
		"designer",
		call("ground", {
			name: "Revise the book",
			playbook: "refactoring",
			route: "precedent",
		}),
		idle,
	);
	await s.settle();
	const first = JSON.stringify(checks.slice(0, 1));
	for (const file of [first, checksFile]) {
		await upload(s, file);
		assert.equal((await s.toolReplies("checks"))[0]?.isError, false);
		assert.equal((await s.work()).checksFile, file);
		assert.deepEqual((await s.work()).procedures, []);
		assert.equal(git(s.root, "branch", "--list", "trunk"), "");
		assert.equal(git(s.root, "rev-parse", "main"), base);
		assert.equal(git(s.root, "status", "--porcelain"), "");
	}
	await s.send(
		s.desk.id,
		"designer",
		call("propose", { document: "Revise the book." }),
	);
	await s.settle();
	assert.ok(
		(await s.opened("design")).text
			.split("\n")
			.includes(
				`> Keel will add ${manifest}: lint, test if missing at build start.`,
			),
	);
	await s.choice("design", "approve");
	const trunk = git(s.root, "rev-parse", "trunk");
	assert.equal(git(s.root, "show", "-s", "--format=%P", trunk), base);
	assert.equal(git(s.root, "rev-parse", "main"), base);
	assert.equal(git(s.root, "show", `trunk:${manifest}`), checksFile.trimEnd());
	assert.equal((await s.build()).trunk, trunk);
	const w = await s.assign("Revise the book");
	const agent = await s.h.snapshot(AgentDoc, w.id, ctx);
	assert.ok(
		agent?.tools &&
			"remove" in agent.tools &&
			agent.tools.remove.includes("checks"),
	);
	await writeFiles(w.tree.path, { book: "revised\n" });
	git(w.tree.path, "commit", "-am", "Revise book");
	s.providers.verifier!.setResponses([pass]);
	await s.coord("merge", { worker: "w1" });
	s.providers.verifier!.setResponses([pass]);
	await s.coord("finish", { report });
	assert.ok(
		(await s.opened("handover")).text
			.split("\n")
			.includes(`Keel added ${manifest}: lint, test.`),
	);
});

test("cancelling while the build waits for checks does not leave a live start", {
	timeout: 15000,
}, async (t) => {
	const s = await setup(t, false);
	await s.begin();
	await s.send(s.desk.id, "designer", call("request_cancel"));
	await s.desk.waitForIdle(ctx);
	await s.choice("cancel", "cancel");
	assert.equal((await s.work()).delivery.at, "closed");
	assert.equal(git(s.root, "branch", "--list", "trunk"), "");
});

test("a crash after publishing the checks commit resumes without committing twice", {
	timeout: 30000,
}, async (t) => {
	const s = await setup(t, false, true);
	await s.begin();
	await s.h.close(ctx);
	const probe = fileURLToPath(
		new URL("./fixtures/checks-restart.ts", import.meta.url),
	);
	const run = (phase: string) =>
		promisify(execFile)(
			process.execPath,
			[probe, s.root, s.file, String(s.desk.id), phase, s.counter],
			{ timeout: 15000 },
		);
	await assert.rejects(run("publish"), {
		signal: "SIGKILL",
		stdout: "published\n",
	});
	const trunk = git(s.root, "rev-parse", "trunk");
	await run("resume");
	assert.equal(git(s.root, "rev-parse", "trunk"), trunk);
	assert.equal(git(s.root, "reflog", "show", "--format=%H", "trunk"), trunk);
	await assert.rejects(readFile(s.counter, "utf8"), { code: "ENOENT" });
});

test("missing checks on the trunk Keel takes name its branch and commit", async (t) => {
	const { s } = await mergedBook(t);
	git(s.root, "rm", ".keel/checks.json");
	git(s.root, "commit", "-m", "remove checks from trunk");
	git(s.root, "branch", "-f", "trunk", "HEAD");
	const trunk = git(s.root, "rev-parse", "trunk");
	s.providers.verifier!.setResponses([pass]);
	await s.coord("finish", { report });
	const { text } = await s.opened("stuck");
	assert.ok(
		text.includes(
			`.keel/checks.json is missing from trunk at ${trunk.slice(0, 7)}.`,
		),
		text,
	);
	assert.equal(git(s.root, "rev-parse", "trunk"), trunk);
});

test("a worker and its verifier cannot bypass either publication gate", {
	// About 4 s alone; the acceptance gate runs it beside the other real-Git suites.
	timeout: 30000,
}, async (t) => {
	const s = await setup(t);
	const source = await s.h.commit(
		(tx) =>
			tx.appendEntry(DocumentEntry, s.desk.id, {
				data: { text: "Previous book format." },
			}),
		ctx,
	);
	await s.begin(`entry:${s.desk.id}/${source.id}`, {
		document: longDesign,
		details,
	});
	const b = await s.build();
	const inbox = await s.messages(b.coordinator);
	assert.ok(inbox.includes(longDesign));
	assert.match(
		inbox,
		/Builder details.*the coordinator owns the build plan.*guidance the coordinator may change.*the design takes precedence.*conflict.*Preserve the index/is,
	);
	s.providers.worker!.setResponses([
		fauxAssistantMessage("Use an explicit result."),
	]);
	s.providers.verifier!.setResponses([
		fauxAssistantMessage("Throw on failure."),
	]);
	s.providers.designer!.setResponses([
		(request) => {
			const input = JSON.stringify(request.messages.at(-1)?.content);
			assert.match(input, /Compare error handling.*Recoverability/);
			assert.match(input, /Use an explicit result.*Throw on failure/);
			assert.doesNotMatch(input, /implementation_seat|worker\/|verifier\//);
			return call("judge", {
				base: "A",
				scores: [
					{ candidate: "A", score: 9 },
					{ candidate: "B", score: 5 },
				],
				report: "Prefer an explicit result.",
			});
		},
	]);
	await s.coord("arena", {
		kind: "implementation",
		task: "Compare error handling.",
		rubric: "Recoverability",
	});
	const arenaId = (await s.work()).arenas![0]!;
	assert.equal(
		(await s.h.commit((tx) => tx.entry(ArenaEntry, arenaId), ctx))?.data
			.judgement?.base,
		"A",
	);
	assert.match(await s.messages(b.coordinator), /Prefer an explicit result/);
	assert.doesNotMatch(await s.messages(s.desk.id), /Prefer an explicit result/);
	s.providers.worker!.setResponses([
		fauxAssistantMessage("Designer-only evidence."),
	]);
	await s.send(
		s.desk.id,
		"designer",
		call("arena", { kind: "explore", task: "Trace the reader." }),
		idle,
		idle,
	);
	await s.settle();
	assert.match(await s.messages(s.desk.id), /Designer-only evidence/);
	assert.doesNotMatch(
		await s.messages(b.coordinator),
		/Designer-only evidence/,
	);
	await s.coord("playbook", { name: "verify" });
	const tip = () => git(s.root, "rev-parse", b.branch);
	assert.equal(git(s.root, "rev-parse", "trunk"), b.trunk);
	assert.equal(
		await conversationName(s.h, b.coordinator, ctx),
		"coordinator · Revise the book",
	);
	const name = "Restore the first edition";
	assert.equal(
		await s.h.commit((tx) => renameConversation(tx, s.desk.id, name), ctx),
		true,
	);
	const w = await s.assign("Change the first page", undefined, failure);
	assert.equal(git(w.tree.path, "rev-parse", "HEAD"), b.head);
	assert.equal((await s.h.snapshot(AgentDoc, w.id, ctx))!.cwd, w.tree.path);
	assert.equal(await conversationName(s.h, w.id, ctx), `w1 · ${name}`);
	assert.match(await s.messages(b.coordinator), /Invalid request/);
	await s.send(
		w.id,
		"worker",
		call("principle", { name: "prove-it-works" }),
		idle,
	);
	await s.settle();
	const again = await s.assign(
		"Keep the index",
		"w1",
		fauxAssistantMessage("Index kept."),
	);
	assert.notEqual(again.id, w.id);
	assert.deepEqual(again.tree, w.tree);
	assert.doesNotMatch(await s.messages(w.id), /Keep the index/);
	await writeFiles(w.tree.path, {
		book: "revised book\n",
		".keel/checks.json": "[]",
		broken: "no",
	});
	await s.coord("merge", { worker: "w1" });
	assert.match(await s.messages(b.coordinator), /dirty.*broken/is);
	git(w.tree.path, "add", ".");
	git(w.tree.path, "commit", "-m", "change book");
	await s.coord("merge", { worker: "w1" });
	assert.match(await s.messages(b.coordinator), /book-proof.*revised book/is);
	assert.equal(tip(), b.head);
	git(w.tree.path, "rm", "broken");
	git(w.tree.path, "commit", "-m", "repair");
	for (const [response, reason] of [
		[idle, /inconclusive/i],
		[failure, /Invalid request/i],
		[
			call("verdict", { outcome: "block", text: "Missing page numbers" }),
			/Missing page numbers/,
		],
	] as const) {
		s.providers.verifier!.setResponses([response]);
		await s.coord("merge", { worker: "w1" });
		assert.match(await s.messages(b.coordinator), reason);
		assert.equal(tip(), b.head);
		assert.equal(
			git(s.root, "worktree", "list", "--porcelain").match(/^worktree /gm)
				?.length,
			2,
		);
	}
	const blockedMergeVerifier = (await s.work()).agents.at(-1)!;
	const workerHead = git(w.tree.path, "rev-parse", "HEAD");
	await writeFiles(w.tree.path, { book: "unfinished page numbers" });
	const round = await s.assign(
		"Restore page numbers",
		"w1",
		fauxAssistantMessage("Page numbers restored."),
	);
	assert.notEqual(round.id, again.id);
	assert.deepEqual(round.tree, w.tree);
	assert.equal(
		await conversationName(s.h, round.id, ctx),
		`w1 · round 3 · ${name}`,
	);
	assert.equal((await s.h.snapshot(AgentDoc, round.id, ctx))!.cwd, w.tree.path);
	assert.equal(git(w.tree.path, "rev-parse", "HEAD"), workerHead);
	assert.equal(
		await readFile(join(w.tree.path, "book"), "utf8"),
		"unfinished page numbers",
	);
	git(w.tree.path, "restore", "book");
	const [brief, ...extra] = await s.inputTexts(round.id);
	assert.deepEqual(extra, []);
	assert.match(
		brief!,
		/^Restore page numbers[\s\S]+Change the first page[\s\S]+Keep the index[\s\S]+Index kept\.[\s\S]+Missing page numbers/,
	);
	assert.doesNotMatch(brief!, /Invalid request|inconclusive|prove-it-works/);
	assert.doesNotMatch(await s.messages(again.id), /Restore page numbers/);
	const entries = (
		await (await s.h.conversation(round.id, ctx))!.entries(
			{},
			200,
			undefined,
			ctx,
		)
	).items;
	assert.deepEqual(
		entries
			.flatMap((e) => e.model ?? [])
			.filter((m) => m.role !== "system")
			.map((m) => m.role)
			.sort(),
		["assistant", "user"],
	);

	let candidate = "";
	let evidence = "";
	let verifierRead: ModelMessage | undefined;
	s.providers.verifier!.setResponses([
		async (context) => {
			evidence = JSON.stringify(context.messages.at(-1));
			const verifier = (await s.work()).agents.at(-1)!;
			const record = await s.h.commit((tx) => tx.conversation(verifier), ctx);
			assert.equal(record?.owner?.conversationId, s.desk.id);
			const cwd = (await s.h.snapshot(AgentDoc, verifier, ctx))!.cwd!;
			assert.equal(git(cwd, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD");
			candidate = git(cwd, "rev-parse", "HEAD");
			assert.equal(tip(), b.head);
			const prompt = context.messages
				.flatMap((m) =>
					m.role === "system" ? Object.values(m.sections ?? {}) : [],
				)
				.join("\n");
			assert.match(prompt, /\n- read_design:/);
			assert.doesNotMatch(
				prompt,
				/\n- design:|Use (?:design|read_design) before you start a task/,
			);
			assert.match(
				prompt,
				/Use `read_design` to consult the binding requirements and owner notes/,
			);
			return call("read_design");
		},
		({ messages }) => {
			verifierRead = messages.at(-1);
			return call("playbook", { name: "verify" });
		},
		call("verdict", { outcome: "pass", text: longVerdict }),
	]);
	await s.coord("merge", { worker: "w1" });
	const mergeVerifier = (await s.work()).agents.at(-1)!;
	assert.equal(
		await conversationName(s.h, mergeVerifier, ctx),
		`verify w1 · ${name}`,
	);
	assert.ok(evidence.includes(`Design for \\"${name}\\"`));
	assert.equal(tip(), candidate);
	assert.notEqual(candidate, b.head);
	for (const fact of [
		candidate,
		b.head,
		"book-proof",
		"revised book",
		".keel/checks.json",
		longDesign,
		"Change the first page",
		"Keep the index",
		"Page numbers restored.",
	])
		assert.ok(evidence.includes(fact), fact);
	assert.equal(
		(await readFile(s.counter, "utf8"))
			.split("\n")
			.filter((s) => s === candidate).length,
		1,
	);
	assert.equal(
		git(s.root, "worktree", "list", "--porcelain").match(/^worktree /gm)
			?.length,
		2,
	);
	assert.ok(
		!evidence.includes("Builder details"),
		"Verifier input includes the builder details heading.",
	);
	assert.ok(
		!evidence.includes(details),
		"Verifier input includes the builder details.",
	);
	const design = designText(verifierRead);
	assert.match(
		design,
		/^Design for .* settled by reference .* · playbook feature/,
	);
	assert.ok(design.endsWith(longDesign));
	assert.doesNotMatch(design, /Builder details|Preserve the index before/);
	assert.ok(evidence.includes(JSON.stringify(design).slice(1, -1)));
	let coordinatorRead: ModelMessage | undefined;
	await s.send(
		b.coordinator,
		"coordinator",
		call("read_design"),
		({ messages }) => {
			coordinatorRead = messages.at(-1);
			return idle;
		},
	);
	await s.settle();
	assert.equal(designText(coordinatorRead), design);
	const beforeFinish = (await s.work()).agents;
	await s.coord("finish");
	assert.equal((await s.work()).delivery.at, "build");
	assert.deepEqual((await s.work()).agents, beforeFinish);
	const replies = (
		await (await s.h.conversation(b.coordinator, ctx))!.entries(
			{},
			200,
			undefined,
			ctx,
		)
	).items;
	assert.ok(
		replies
			.flatMap(({ model }) => model ?? [])
			.some(
				(m) =>
					m.role === "toolResult" &&
					m.toolName === "finish" &&
					m.isError &&
					/report/i.test(JSON.stringify(m.content)),
			),
	);
	s.providers.verifier!.setResponses([
		call("verdict", { outcome: "block", text: "Full book lacks a cover." }),
	]);
	await s.coord("finish", {
		report: "Earlier report, which should be replaced.",
	});
	assert.equal((await s.work()).delivery.at, "build");
	assert.match(await s.messages(b.coordinator), /Full book lacks a cover/);
	const blockVerifier = (await s.work()).agents.at(-1)!;
	s.providers.verifier!.setResponses([
		call("verdict", { outcome: "pass", text: longVerdict }),
	]);
	await s.coord("finish", { report });
	const finished = await s.work();
	const d = finished.delivery;
	assert.ok(d.at === "handover");
	assert.equal(git(s.root, "rev-parse", "trunk"), d.landed.sha);
	assert.equal(git(s.root, "show", "-s", "--format=%P", "trunk"), b.trunk);
	const { d: handover, text: basis } = await s.opened("handover");
	assert.equal(handover.title, `${name} · hand-over`);
	assert.equal(git(s.root, "show", "-s", "--format=%s", "trunk"), name);
	assert.doesNotMatch(
		basis,
		/entry:|\bDesign \d+|keel:\d+:|Private design|Private verifier|Earlier report|Missing page numbers|Full book lacks/,
	);
	assert.ok(basis.length < 4000, String(basis.length));
	assert.deepEqual(basis.split("\n\n"), [
		`# ${name} · hand-over`,
		`Landed ${d.landed.sha.slice(0, 7)} on trunk from ${b.trunk.slice(0, 7)}.`,
		"## Coordinator's report",
		report,
		"## Decisions",
		`Design: settled by reference in "${name}" (#${s.desk.id}).`,
		"This handover stays local. Keel will not open a pull request.",
		`Arenas\n- implementation by coordinator · implementation_seat_1 (worker/${s.providers.worker!.getModel().id}), implementation_seat_2 (verifier/${s.providers.verifier!.getModel().id}) · judge pick A\n- explore by designer · explorer (worker/${s.providers.worker!.getModel().id}) · answers only`,
		"Checks at landing: book-proof pass.",
		`Verification:\n- Merge of w1: block (#${blockedMergeVerifier}).\n- Merge of w1: pass (#${mergeVerifier}).\n- Full build: block (#${blockVerifier}).\n- Full build: pass (#${finished.agents.at(-1)}).`,
		"Guidance read\nCoordinator: verify.\nWorkers: prove-it-works.\nVerifiers: verify.",
	]);
	assert.throws(
		() => git(s.root, "merge-base", "--is-ancestor", workerHead, d.landed.sha),
		{ status: 1 },
	);
	assert.equal(
		git(s.root, "rev-parse", `${candidate}^{tree}`),
		git(s.root, "rev-parse", `${d.landed.sha}^{tree}`),
	);
	const closing = await holdRoles(t, s, b.coordinator, round.id);
	try {
		await s.choice("handover", "accept");
		assert.ok(closing.roles.every(({ signal }) => signal.aborted));
	} finally {
		closing.release();
	}
	const closed = await s.work();
	assert.equal(closed.delivery.at, "closed");
	assert.equal(git(s.root, "show", "trunk:book"), "revised book");
	assert.equal(git(s.root, "for-each-ref", "refs/heads/keel/"), "");
	assert.doesNotMatch(git(s.root, "worktree", "list"), /w1/);
	const status = buildStatus(closed, 0);
	const events = JSON.stringify(
		await s.h.commit(
			async (tx) => tx.scanEntries({ conversationId: await eventLog(tx) }, 100),
			ctx,
		),
	);
	for (const output of [status, events]) {
		assert.ok(output.includes(d.landed.sha));
		assert.ok(output.includes(w.tree.branch));
		assert.ok(output.includes(b.branch));
		assert.match(output, /Removed:/);
	}
	assert.equal(git(s.root, "rev-parse", "main"), b.trunk);
});
test("full verification runs only carried checks on the exact head and blocks tracked writes", {
	timeout: 30000,
}, async (t) => {
	const s = await setup(t);
	const scoped = join(s.root, "scoped-runs");
	const always = s.counter;
	const flag = join(s.root, "mutate");
	const spec = (id: string, log: string) => ({
		id,
		argv: [
			"sh",
			"-c",
			'git rev-parse HEAD | tee -a "$1"; if test -f "$2"; then echo dirty > book; fi',
			"check",
			log,
			flag,
		],
		timeoutMs: 5000,
	});
	await writeFiles(s.root, {
		".keel/checks.json": JSON.stringify([
			{ ...spec("rust", scoped), inputs: ["book"] },
			spec("always", always),
		]),
	});
	git(s.root, "commit", "-am", "declare inputs");
	await s.begin();
	const { tree } = await s.assign("Edit book");
	await writeFiles(tree.path, { book: "edition two" });

	git(tree.path, "commit", "-am", "edit");
	s.providers.verifier!.setResponses([pass]);
	await s.coord("merge", { worker: "w1" });
	const first = (await s.build()).head;
	s.providers.worker!.setResponses([idle]);
	await s.coord("assign", { task: "Add notes" });
	const next = (await s.build()).workers.w2!.worktree!;
	await writeFiles(next.path, { notes: "commentary" });
	git(next.path, "add", "notes");
	git(next.path, "commit", "-m", "notes");
	s.providers.verifier!.setResponses([pass]);
	await s.coord("merge", { worker: "w2" });
	const final = (await s.build()).head;
	assert.notEqual(first, final);
	assert.equal(await readFile(scoped, "utf8"), first + "\n");
	assert.equal(await readFile(always, "utf8"), first + "\n" + final + "\n");
	await writeFiles(s.root, { mutate: "yes" });
	s.providers.verifier!.setResponses([pass]);
	await s.coord("finish", { report });
	assert.equal((await s.work()).delivery.at, "build");
	assert.match(await s.messages((await s.build()).coordinator), /book/);
	assert.equal(await readFile(scoped, "utf8"), first + "\n" + final + "\n");
	assert.equal(await readFile(always, "utf8"), first + "\n" + final + "\n");
	await unlink(flag);
	s.providers.verifier!.setResponses([pass]);
	await s.coord("finish", { report });
	assert.equal((await s.work()).delivery.at, "handover");
	const receipt = (await s.build()).receipts!.reports.find(
		(r) => r.id === "rust",
	)!;
	assert.equal(receipt.reusedFrom, undefined);
	assert.equal(receipt.tail.trim(), final);
	assert.equal(
		await readFile(scoped, "utf8"),
		first + "\n" + final + "\n" + final + "\n",
	);
});

test("closing a verified trunk take removes the group only after the accepted squash is on trunk", {
	timeout: 30_000,
}, async (t) => {
	const s = await setup(t);
	await s.begin();
	const w1 = (await s.assign("Foreword")).tree;
	await s.assign("Appendix");
	const w2 = (await s.build()).workers.w2!.worktree!;
	for (const [tree, name] of [
		[w1, "foreword"],
		[w2, "appendix"],
	] as const) {
		await writeFiles(tree.path, { [name]: name });
		git(tree.path, "add", name);
		git(tree.path, "commit", "-m", name);
	}
	s.providers.verifier!.setResponses([pass]);
	await s.coord("merge", { worker: "w1", companions: ["w2"] });
	const beforeTake = await s.build();
	assert.ok(beforeTake.workers.w2!.merged);
	git(s.root, "switch", "trunk");
	git(s.root, "commit", "--allow-empty", "-m", "advance trunk while building");
	const trunk = git(s.root, "rev-parse", "trunk");
	s.providers.verifier!.setResponses([pass, pass]);
	await s.coord("finish", { report });
	const d = (await s.work()).delivery;
	assert.ok(d.at === "handover");
	assert.equal(d.landed.from, trunk);
	assert.notEqual(d.build.head, beforeTake.head);
	assert.equal(d.build.receipts?.sha, d.build.head);
	assert.equal(git(s.root, "show", "-s", "--format=%P", "trunk"), trunk);
	assert.equal(
		git(s.root, "rev-parse", "trunk^{tree}"),
		git(s.root, "rev-parse", d.build.head + "^{tree}"),
	);
	assert.throws(
		() => git(s.root, "merge-base", "--is-ancestor", w2.branch, "trunk"),
		{ status: 1 },
	);
	assert.equal(git(s.root, "rev-parse", w2.branch), d.build.workers.w2!.merged);
	await s.choice("handover", "accept");
	assert.equal(git(s.root, "for-each-ref", "refs/heads/keel/"), "");
	assert.equal(git(s.root, "rev-parse", "trunk"), d.landed.sha);
	assert.equal(git(s.root, "show", "trunk:appendix"), "appendix");
});

test("a missing stop target faults the drain and retains an accepted no-op build", {
	timeout: 30_000,
}, async (t) => {
	const s = await setup(t);
	await s.begin();
	const w1 = await s.assign("Confirm no change.");
	git(w1.tree.path, "commit", "--allow-empty", "-m", "no content changes");
	s.providers.verifier!.setResponses([pass]);
	await s.coord("merge", { worker: "w1" });
	s.providers.verifier!.setResponses([pass]);
	await s.coord("finish", { report });
	const d = (await s.work()).delivery;
	assert.ok(d.at === "handover");
	assert.equal(d.landed.changed, false);
	const { stop } = await import("../src/agent.ts");
	const { background } = await import("../src/shell.ts");
	const missing = 999999999 as ConversationId;
	const id = await s.h.commit(async (tx) => {
		const id = await tx.createTask(
			stop,
			{ conversation: missing },
			background(s.desk.id as WorkId),
		);
		(await tx.doc(WorkDoc, s.desk.id)).procedures.push(id);
		return id;
	}, ctx);
	const {
		state: { outcome },
	} = await s.h.waitForTask(id, ctx);
	assert.equal(outcome.status, "faulted");
	await s.choice("handover", "accept");
	const closed = await s.work();
	assert.ok(
		closed.delivery.at === "closed" && closed.delivery.outcome === "accepted",
	);
	const status = buildStatus(closed, 0);
	assert.match(status, /stop/i);
	assert.ok(status.includes(String(missing)));
	assert.equal(
		git(s.root, "rev-parse", w1.tree.branch),
		d.build.workers.w1!.merged,
	);
	assert.equal(
		git(w1.tree.path, "rev-parse", "HEAD"),
		d.build.workers.w1!.merged,
	);
});

async function mergedBook(t: TestContext, sqlite = false) {
	const s = await setup(t, true, sqlite);
	await s.begin();
	const b = await s.build(),
		w = await s.assign("Revise the book");
	await writeFiles(w.tree.path, { book: "revised" });
	git(w.tree.path, "commit", "-am", "Revise book");
	s.providers.verifier!.setResponses([pass]);
	await s.coord("merge", { worker: "w1" });
	git(s.root, "switch", "-c", "independent", "trunk");
	async function move(files: Record<string, string>) {
		await writeFiles(s.root, files);
		git(s.root, "add", ...Object.keys(files));
		git(s.root, "commit", "-m", "Independent change");
		git(s.root, "branch", "-f", "trunk", "HEAD");
		return git(s.root, "rev-parse", "trunk");
	}
	return { s, b, move };
}
test("a competing CAS requires checks and a fresh review on each one-parent target", async (t) => {
	const { s, b, move } = await mergedBook(t);
	let trunk = await move({
		".keel/checks.json": JSON.stringify([
			{ id: "new-check", argv: ["true"], timeoutMs: 5000 },
		]),
	});
	const seen: string[] = [];
	const verifiers: ConversationId[] = [];
	s.providers.verifier!.setResponses([
		pass,
		...[0, 1].map((i) => async () => {
			const verifier = (await s.work()).agents.at(-1)!;
			const cwd = (await s.h.snapshot(AgentDoc, verifier, ctx))!.cwd!;
			verifiers.push(verifier);
			seen.push(git(cwd, "rev-parse", "HEAD"));
			assert.equal(git(cwd, "show", "-s", "--format=%P", "HEAD"), trunk);
			if (!i) trunk = await move({ second: "move" });
			return pass;
		}),
	]);
	await s.coord("finish", { report });
	const d = (await s.work()).delivery;
	assert.ok(d.at === "handover", JSON.stringify(d));
	assert.equal(seen.length, 2);
	assert.equal(d.landed.sha, seen[1]);
	assert.equal(d.landed.from, trunk);
	s.providers.designer!.setResponses([idle]);
	const basis = await s.choice("handover", "reject", "The index is missing.");
	assert.match(basis, /Checks at landing: new-check pass\./);
	assert.doesNotMatch(basis, /book-proof/);
	for (const verifier of verifiers)
		assert.ok(basis.includes(`- Landing: pass (#${verifier}).`));
	assert.equal(git(s.root, "rev-parse", "trunk"), seen[1]);
	assert.equal(git(s.root, "rev-parse", "main"), b.trunk);
	assert.match(
		JSON.stringify(
			(await s.desk.entries({}, 200, undefined, ctx)).items.filter(
				(e) => e.kind === "keel.item",
			),
		),
		/The index is missing/,
	);
});
test("a moved trunk already in the build ancestry still requires checks and a landing pass", async (t) => {
	const { s } = await mergedBook(t);
	const { workers, head } = await s.build();
	const ancestor = workers.w1!.merged!;
	git(s.root, "branch", "-f", "trunk", ancestor);
	const before = await readFile(s.counter, "utf8");
	s.providers.verifier!.setResponses([
		pass,
		call("verdict", {
			outcome: "block",
			text: "Reject landing on the new trunk.",
		}),
	]);
	await s.coord("finish", { report });
	assert.equal((await s.work()).delivery.at, "build");
	assert.match(
		await s.messages((await s.build()).coordinator),
		/Reject landing on the new trunk/,
	);
	assert.notEqual(await readFile(s.counter, "utf8"), before);
	assert.equal(git(s.root, "rev-parse", "trunk"), ancestor);
	assert.notEqual(head, ancestor);
});
test("hand-over reports a no-op when trunk already holds the tree", async (t) => {
	const { s, move } = await mergedBook(t);
	const trunk = await move({ book: "revised" });
	await s.coord("file", { text: "Keep the index" });
	await s.coord("route", { item: 1, action: "build", note: "In this edition" });
	s.providers.verifier!.setResponses([pass, pass]);
	await s.coord("finish", { report });
	assert.ok(
		(await s.choice("handover", "accept")).includes(
			`Trunk already held this change at ${trunk.slice(0, 7)}.`,
		),
	);
	assert.equal(
		await s.h.commit(async (tx) => (await itemAt(tx, 1))?.routing.status, ctx),
		"done",
	);
	assert.equal(git(s.root, "rev-parse", "trunk"), trunk);
});
test("a take conflict returns the opposing tip and paths without advancing trunk", async (t) => {
	const { s, b, move } = await mergedBook(t);
	const trunk = await move({ book: "conflicting edition" });
	s.providers.verifier!.setResponses([pass]);
	await s.coord("finish", { report });
	assert.equal((await s.work()).delivery.at, "build");
	assert.equal((await s.build()).takeTrunk, trunk);
	assert.match(await s.messages(b.coordinator), /conflict.*book/is);
	assert.equal(git(s.root, "rev-parse", "trunk"), trunk);
});
test("a clean checked-out trunk lands and keeps the owner's untracked files", async (t) => {
	const { s, b } = await mergedBook(t);
	git(s.root, "switch", "trunk");
	await writeFiles(s.root, { draft: "private notes" });
	s.providers.verifier!.setResponses([pass]);
	await s.coord("finish", { report });
	await s.opened("handover");
	assert.equal(git(s.root, "branch", "--show-current"), "trunk");
	assert.notEqual(git(s.root, "rev-parse", "HEAD"), b.trunk);
	assert.equal(git(s.root, "rev-parse", "main"), b.trunk);
	assert.equal(git(s.root, "status", "--porcelain"), "?? checks-run\n?? draft");
	assert.equal(await readFile(join(s.root, "book"), "utf8"), "revised");
	assert.equal(await readFile(join(s.root, "draft"), "utf8"), "private notes");
});

test("retry after an obstructed CAS cannot publish a different prepared commit under the old pass", async (t) => {
	const { s, move } = await mergedBook(t);
	const trunk = await move({ foreword: "new" });
	git(s.root, "switch", "trunk");
	await writeFiles(s.root, { book: "owner edit" });
	git(s.root, "add", "book");
	await writeFiles(s.root, { foreword: "owner draft" });
	s.providers.verifier!.setResponses([pass, pass]);
	await s.coord("finish", { report });
	const { text } = await s.opened("stuck");
	assert.ok(
		text.includes(`Commit or stash your changes in ${s.root}, then retry.`),
		text,
	);
	assert.equal(git(s.root, "rev-parse", "trunk"), trunk);
	assert.equal(
		git(s.root, "status", "--porcelain"),
		"M  book\n M foreword\n?? checks-run",
	);
	git(s.root, "stash", "push");
	s.providers.verifier!.setResponses([
		call("verdict", { outcome: "block", text: "Rejected replacement SHA." }),
	]);
	await s.choice("stuck", "retry");
	assert.equal((await s.work()).delivery.at, "build");
	assert.equal(git(s.root, "rev-parse", "trunk"), trunk);
});
test("a landing block returns the combined head and receipts without moving trunk", async (t) => {
	const { s, b, move } = await mergedBook(t);
	const trunk = await move({ foreword: "new" });
	s.providers.verifier!.setResponses([
		pass,
		call("verdict", { outcome: "block", text: "Missing attribution." }),
	]);
	await s.coord("finish", { report });
	assert.equal((await s.work()).delivery.at, "build");
	assert.equal(
		(await s.build()).receipts?.sha,
		git(s.root, "rev-parse", b.branch),
	);
	assert.match(await s.messages(b.coordinator), /Missing attribution/);
	assert.equal(git(s.root, "rev-parse", "trunk"), trunk);
});
test("landing resumes at each persisted boundary with one review and one trunk update", async (t) => {
	const { s, b, move } = await mergedBook(t, true);
	const trunk = await move({ foreword: "new" });
	await s.h.close(ctx);
	const probe = fileURLToPath(
		new URL("./fixtures/build-restart.ts", import.meta.url),
	);
	for (const phase of [
		"pin",
		"take",
		"prepare",
		"reviewed",
		"claim",
		"publish",
		"handover",
	]) {
		const child = promisify(execFile)(
			process.execPath,
			[probe, s.file, String(s.desk.id), phase, "land"],
			{ timeout: 15000 },
		);
		if (phase === "handover") await child;
		else
			await assert.rejects(child, { signal: "SIGKILL", stdout: phase + "\n" });
	}
	assert.equal(git(s.root, "show", "-s", "--format=%P", "trunk"), trunk);
	assert.equal(git(s.root, "rev-parse", "main"), b.trunk);
	assert.equal(
		(await readFile(s.counter, "utf8")).trim().split("\n").length,
		2,
	);
});
test("rework survives crashes after child creation and assignment admission", async (t) => {
	const s = await setup(t, true, true);
	await s.begin();
	const w = await s.assign("Edit the book.");
	await writeFiles(w.tree.path, { book: "saved" });
	git(w.tree.path, "commit", "-am", "save book");
	const sha = git(w.tree.path, "rev-parse", "HEAD");
	await s.h.close(ctx);
	const probe = fileURLToPath(
		new URL("./fixtures/build-restart.ts", import.meta.url),
	);
	for (const phase of ["child", "admitted", "complete"]) {
		const child = promisify(execFile)(
			process.execPath,
			[probe, s.file, String(s.desk.id), phase, "rework"],
			{ timeout: 15000 },
		);
		if (phase === "complete") await child;
		else
			await assert.rejects(child, { signal: "SIGKILL", stdout: phase + "\n" });
	}
	assert.equal(git(w.tree.path, "rev-parse", "HEAD"), sha);
});
test("interrupted merge phases reuse the verifier, proof, and Git update", async (t) => {
	const s = await setup(t, true, true);
	await s.begin();
	const b = await s.build(),
		w = await s.assign("Change the book");
	await writeFiles(w.tree.path, { book: "recovered" });
	git(w.tree.path, "commit", "-am", "edit book");
	await s.h.close(ctx);
	const probe = fileURLToPath(
		new URL("./fixtures/build-restart.ts", import.meta.url),
	);
	for (const phase of [
		"plan",
		"review",
		"verdict",
		"advance",
		"cleanup",
		"complete",
	]) {
		const child = promisify(execFile)(
			process.execPath,
			[probe, s.file, String(s.desk.id), phase],
			{ timeout: 15000 },
		);
		if (phase === "complete") await child;
		else
			await assert.rejects(child, { signal: "SIGKILL", stdout: phase + "\n" });
	}
	const head = git(s.root, "rev-parse", b.branch);
	assert.notEqual(head, b.head);
	assert.equal(await readFile(s.counter, "utf8"), head + "\n");
	assert.equal(
		git(s.root, "worktree", "list", "--porcelain").match(/^worktree /gm)
			?.length,
		2,
	);
});
test("a changed binding returns the stale attempt and keeps the old merge unpublished", {
	timeout: 15000,
}, async (t) => {
	const s = await setup(t);
	await s.begin();
	const b = await s.build();
	const { tree } = await s.assign("Edit page one.");
	await writeFiles(tree.path, { book: "first change" });
	git(tree.path, "commit", "-am", "edit");
	const entered = latch<void>(),
		release = latch<void>();
	s.providers.verifier!.setResponses([
		async () => {
			entered.resolve();
			await release.promise;
			return call("verdict", {
				outcome: "pass",
				text: "Checked only page one.",
			});
		},
		idle,
	]);
	await s.coord("merge", { worker: "w1" }, false);
	await entered.promise;
	try {
		await (
			await s.send(
				s.desk.id,
				"designer",
				call("ground", {
					name: "Edit",
					playbook: "feature",
					route: "reference",
					reference: "git:" + b.head + ":book",
				}),
				call("propose", { document: "Also check the index." }),
			)
		).wait(ctx);
		assert.equal((await s.work()).design.bindings.length, 2);
	} finally {
		release.resolve();
	}
	await s.settle();
	const after = await s.build();
	assert.equal(after.head, b.head);
	assert.equal(after.workers.w1!.merged, null);
	const result = after.workers.w1!.lastReturn;
	assert.ok(result?.kind === "blocked");
	assert.match(result.text, /design changed/i);
	assert.match(result.text, /Checked only page one/);
});

test("grouped merges check and publish only the reviewed combination", async (t) => {
	const s = await setup(t);
	await s.begin();
	const b = await s.build();
	await s.assign(
		"Revise page one.",
		undefined,
		fauxAssistantMessage("First page done."),
	);
	await s.assign(
		"Add an index.",
		undefined,
		fauxAssistantMessage("Index done."),
	);
	const { w1, w2 } = (await s.build()).workers;
	const first = w1!.worktree!.path,
		second = w2!.worktree!.path;
	for (const [path, book] of [
		[first, "page one"],
		[second, "competing edit"],
	] as const) {
		await writeFiles(path, { book });
		git(path, "commit", "-am", "edit book");
	}
	const group = { worker: "w1", companions: ["w2"] };
	await s.coord("merge", group);
	const results = async () =>
		(await s.inputTexts(b.coordinator)).filter((text) =>
			text.startsWith("Merge of "),
		);
	assert.match((await results())[0]!, /w1.*w2.*conflict.*book/s);
	assert.equal(git(s.root, "rev-parse", b.branch), b.head);
	await assert.rejects(readFile(s.counter), { code: "ENOENT" });

	git(second, "restore", "--source=HEAD^", "book");
	await writeFiles(second, { index: "the index" });
	git(second, "add", ".");
	git(second, "commit", "--amend", "--no-edit");
	const heads = [first, second].map((path) => git(path, "rev-parse", "HEAD"));
	s.providers.verifier!.setResponses([
		call("verdict", { outcome: "block", text: "Review the index." }),
	]);
	await s.coord("merge", group);
	assert.ok(
		(await results()).some((text) =>
			/w1.*w2.*blocked.*Review the index/s.test(text),
		),
	);
	assert.equal(git(s.root, "rev-parse", b.branch), b.head);
	const blockedCheck = await readFile(s.counter, "utf8");
	assert.match(blockedCheck, /^[a-f0-9]{40}\n$/);
	const blocked = await s.build();
	assert.equal(blocked.workers.w1!.merged, null);
	assert.equal(blocked.workers.w2!.merged, null);

	let reviewed = "";
	s.providers.verifier!.setResponses([
		async () => {
			const verifier = (await s.work()).agents.at(-1)!;
			const cwd = (await s.h.snapshot(AgentDoc, verifier, ctx))!.cwd!;
			reviewed = git(cwd, "rev-parse", "HEAD");
			git(
				second,
				"commit",
				"--allow-empty",
				"-m",
				"later commit outside this merge",
			);
			return pass;
		},
	]);
	await s.coord("merge", group);
	const messages = await results();
	assert.equal(messages.length, 3);
	assert.ok(messages.some((text) => /w1.*w2.*"kind":"merged"/s.test(text)));
	const verifier = (await s.work()).agents.at(-1)!;
	const evidence = await s.messages(verifier);
	for (const text of [
		"Revise page one.",
		"First page done.",
		"Add an index.",
		"Index done.",
	])
		assert.ok(evidence.includes(text), evidence);
	const tip = git(s.root, "rev-parse", b.branch);
	assert.equal(tip, reviewed);
	assert.equal(await readFile(s.counter, "utf8"), blockedCheck + tip + "\n");
	assert.equal(git(s.root, "rev-parse", tip + "^1^2"), heads[0]);
	assert.equal(git(s.root, "rev-parse", tip + "^2"), heads[1]);
	assert.equal(git(s.root, "show", tip + ":book"), "page one");
	assert.equal(git(s.root, "show", tip + ":index"), "the index");
	const built = await s.build();
	assert.deepEqual([built.workers.w1!.merged, built.workers.w2!.merged], heads);
	assert.equal(built.proofs!.length, 2);
	assert.equal(
		git(s.root, "worktree", "list", "--porcelain").match(/^worktree /gm)
			?.length,
		3,
	);
});
test("queued merges use successive build heads", async (t) => {
	const s = await setup(t);
	await s.begin();
	const b = await s.build();
	await s.assign("Change a");
	await s.assign("Change b");
	for (const [label, file] of [
		["w1", "a"],
		["w2", "b"],
	] as const) {
		const path = (await s.build()).workers[label]!.worktree!.path;
		await writeFiles(path, { [file]: file });
		git(path, "add", file);
		git(path, "commit", "-m", file);
	}
	s.providers.verifier!.setResponses([pass, pass]);
	await s.send(
		b.coordinator,
		"coordinator",
		call("merge", { worker: "w1" }),
		call("merge", { worker: "w2" }),
		idle,
		idle,
		idle,
	);
	await s.settle();
	const tip = git(s.root, "rev-parse", b.branch);
	assert.equal(git(s.root, "show", tip + ":a"), "a");
	assert.equal(git(s.root, "show", tip + ":b"), "b");
	assert.deepEqual((await readFile(s.counter, "utf8")).trim().split("\n"), [
		git(s.root, "rev-parse", tip + "^1"),
		tip,
	]);
});
test("cancelling while the item verifier runs leaves the build unchanged", {
	timeout: 15000,
}, async (t) => {
	const s = await setup(t);
	await s.begin();
	const b = await s.build();
	const w = await s.assign("Edit the book");
	await writeFiles(w.tree.path, { book: "edited" });
	git(w.tree.path, "commit", "-am", "edit book");
	const entered = latch<void>();
	s.providers.verifier!.setResponses([
		async (_, opts) => {
			entered.resolve();
			await new Promise<void>((r) =>
				opts?.signal?.addEventListener("abort", () => r(), { once: true }),
			);
			return pass;
		},
	]);
	await s.coord("merge", { worker: "w1" }, false);
	await entered.promise;
	await s.send(s.desk.id, "designer", call("request_cancel"));
	await s.desk.waitForIdle(ctx);
	await writeFiles(w.tree.path, { draft: "keep this file" });
	await s.choice("cancel", "cancel");
	assert.equal(
		await readFile(join(w.tree.path, "draft"), "utf8"),
		"keep this file",
	);
	assert.match(
		JSON.stringify(
			await s.h.commit(
				async (tx) =>
					tx.scanEntries({ conversationId: await eventLog(tx) }, 100),
				ctx,
			),
		),
		/Kept:.*cancelled/,
	);
	assert.equal((await s.work()).delivery.at, "closed");
	assert.equal(git(s.root, "rev-parse", b.branch), b.head);
	assert.equal(
		git(s.root, "worktree", "list", "--porcelain").match(/^worktree /gm)
			?.length,
		2,
	);
});
