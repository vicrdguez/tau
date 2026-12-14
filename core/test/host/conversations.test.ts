import assert from "node:assert/strict";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import {
	createModels,
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	getCurrentSystemPrompt,
	type ToolResultMessage,
} from "@earendil-works/pi-ai";
import { typesafeProvider } from "@earendil-works/pi-ai/providers/typesafe";
import {
	type ConversationId,
	defineExtension,
	LiveDoc,
	type Tx,
	wrapTool,
} from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { obj } from "@earendil-works/pi-schema";
import { defineTool } from "tau/durable";
import { Codemode } from "../../src/host/catalogue.js";
import { Due, gate, modules, Search } from "./extensions.js";
import { faux, newHome, type Running, start, until } from "./helpers.js";

type Seen = { model: string; tools: string[]; text: string; prompt: string };
const seen: Seen[] = [];
const memoryTools = [
	"memory_decision",
	"memory_handoff",
	"memory_list",
	"memory_read",
	"memory_search",
];
const dispatchTools = ["destinations", "send", "workflow_records"];
const currentPrompt = () => seen.at(-1)?.prompt ?? "";
const preamble =
	"You are a coding assistant running inside Tau, an agent host. Help users inspect files, run commands, and modify code.";
const generalRules = [
	"- Be concise in your responses",
	"- Show file paths clearly when working with files",
];
const block = (prompt: string, name: string) =>
	prompt.split(`<${name}>\n`)[1]?.split(`\n</${name}>`)[0]?.split("\n");
type System = {
	role: string;
	toolsAdded?: { name: string }[];
	toolsRemoved?: { name: string }[];
};
/** The tools a request offers: each system message adds and removes some. */
const offered = (messages: readonly unknown[]) => {
	const tools = new Set<string>();
	for (const message of messages as System[]) {
		if (message.role !== "system") continue;
		for (const tool of message.toolsAdded ?? []) tools.add(tool.name);
		for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
	}
	return [...tools].sort();
};
const record =
	(reply: ReturnType<typeof fauxAssistantMessage>): FauxResponseFactory =>
	(context, _options, _state, model) => {
		seen.push({
			model: model.id,
			tools: offered(context.messages),
			text: JSON.stringify(context),
			prompt: getCurrentSystemPrompt(context.messages),
		});
		return reply;
	};
const call = (name: string, args = {}) =>
	fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
const stopped = (_context: unknown, options?: { signal?: AbortSignal }) =>
	new Promise<never>((_, reject) =>
		options?.signal?.addEventListener("abort", () =>
			reject(new Error("stopped")),
		),
	);

async function project(
	s: Running,
	extensions: string[] = ["flow", "search"],
	workdir = "/srv/p",
) {
	await s.call("bind", { project: "p", workdir, extensions });
	if (extensions.includes("flow"))
		await s.call("setOptions", {
			project: "p",
			extension: "flow",
			patch: { designer: "faux/b" },
		});
}
async function create(s: Running, body: object): Promise<number> {
	const reply = await s.call("create", { project: "p", ...body });
	assert.ok(reply.body.result, JSON.stringify(reply.body));
	return reply.body.result.conversation;
}
async function view(s: Running, conversation: number, name = "open") {
	const watch = s.watch(name, { project: "p", conversation });
	await watch.until((w) => w.value !== undefined, "the first frame");
	watch.close();
	return watch.value;
}
const idle = (s: Running, conversation: number) =>
	until("the conversation is idle", async () => {
		const value = await view(s, conversation);
		return value.docs["pi.live"]?.run === undefined;
	});
const send = (
	s: Running,
	conversation: number,
	text: string,
	more = {},
	as?: string,
) =>
	s.call(
		"input",
		{ project: "p", conversation, text, requestId: text, ...more },
		as,
	);

test("create makes a bare conversation in the working directory, and a workflow's from its entry", async () => {
	const s = await start({ source: () => ({ modules, failures: [] }) });
	try {
		await s.call("bind", {
			project: "p",
			workdir: "/srv/p",
			extensions: ["flow", "search", "gone"],
		});
		const unknown = await s.call("create", {
			project: "p",
			model: "faux/none",
		});
		assert.equal(unknown.status, 409);
		assert.equal(unknown.body.refused?.code, "unknown_model");
		const bare = await create(s, { model: "faux/a" });
		assert.deepEqual((await view(s, bare)).docs["pi.agent"], {
			cwd: "/srv/p",
			model: { provider: "faux", modelId: "a" },
		});
		for (const workflow of ["search", "notes", "nothing"]) {
			const reply = await s.call("create", { project: "p", workflow });
			assert.equal(reply.body.refused?.code, "not_a_workflow", workflow);
		}
		const gone = await s.call("create", { project: "p", workflow: "gone" });
		assert.equal(gone.body.refused?.code, "extension_not_loaded");
		const early = await s.call("create", { project: "p", workflow: "flow" });
		assert.equal(early.status, 409);
		assert.equal(early.body.refused?.code, "options_invalid");
		assert.ok(
			early.body.refused?.errors.some(
				(e: { keyword: string }) => e.keyword === "required",
			),
		);
		await s.call("setOptions", {
			project: "p",
			extension: "flow",
			patch: { designer: "faux/b" },
		});
		const first = await create(s, { workflow: "flow" });
		const second = await create(s, { workflow: "flow" });
		assert.notEqual(first, second, "a resent create makes a second one");
		assert.deepEqual((await view(s, first)).docs["pi.agent"], {
			cwd: "/srv/p",
			model: { provider: "faux", modelId: "b" },
			extensions: { add: ["flow"] },
		});
	} finally {
		gate.release();
		await s.close();
	}
});

test("conversations use project extensions as they are added, removed, and added back", async () => {
	const Closed = defineExtension({
		name: "closed",
		tools: [
			defineTool({
				name: "show_diff",
				description: "Show the diff.",
				parameters: obj({}),
				execute: async () => ({ output: [] }),
			}),
		],
	});
	const s = await start({
		source: () => ({
			modules: {
				...modules,
				closed: { extension: Closed, entry: { extensions: [Closed] } },
			},
			failures: [],
		}),
	});
	try {
		await writeFile(join(s.home, "AGENTS.md"), "Keep reports short.\n");
		await project(
			s,
			[
				"flow",
				"search",
				"closed",
				"coding-tools",
				"codemode",
				"agents-md",
				"system-prompt",
			],
			s.home,
		);
		const bare = await create(s, { model: "faux/a" });
		const designer = await create(s, { workflow: "flow" });
		const reviewer = await create(s, { workflow: "closed" });
		await s.call("setModel", {
			project: "p",
			conversation: reviewer,
			model: "faux/a",
		});
		const ask = async (conversation: number) => {
			s.faux.setResponses([record(fauxAssistantMessage("ok"))]);
			await send(s, conversation, `hi ${seen.length}`);
			await idle(s, conversation);
			return seen.at(-1)?.tools;
		};
		const defaults = [
			"bash",
			"codemode",
			"edit",
			"read",
			"write",
			...memoryTools,
			...dispatchTools,
		];
		assert.deepEqual(await ask(bare), [...defaults, "web_search"].sort());
		const prompt = currentPrompt();
		assert.ok(prompt.startsWith(preamble), prompt);
		assert.deepEqual(block(prompt, "tools"), [
			"- read: Read file contents",
			"- write: Create or overwrite files",
			"- edit: Make precise file edits with exact text replacement, including multiple disjoint edits in one call",
			"- bash: Execute bash commands (ls, grep, find, etc.)",
			"- codemode: Run JavaScript that calls other tools",
			"- send: Start one independent conversation with a self-contained brief or an exact workflow record reference",
			"Additional tools may be available.",
		]);
		const rules = block(prompt, "rules") ?? [];
		assert.match(rules.join("\n"), /direct request from the owner/);
		assert.match(rules.join("\n"), /Never retry a whole group/);
		assert.deepEqual(
			rules.filter(
				(rule) =>
					!/^- (Use send only|Use destinations|For filed work|Report each outcome separately)/.test(
						rule,
					),
			),
			[
				"- Use bash for file operations like ls, rg, find",
				"- Use read to examine files instead of cat or sed.",
				"- Use write only for new files or complete rewrites.",
				"- Use edit for targeted changes. Batch changes to one file in a single call.",
				"- Each edits[].oldText must exactly and uniquely match the original file. Keep matches short and non-overlapping; merge nearby changes without including large unchanged regions.",
				"- Use codemode to batch independent tool calls (Promise.allSettled), chain them, or filter large output, instead of many separate calls.",
				...generalRules,
			],
		);
		assert.match(
			prompt,
			/<tools>[\s\S]*<rules>[\s\S]*<codemode>[\s\S]*<agents-md>[\s\S]*Keep reports short\./,
		);
		const flowTools = ["ask", "explode", "flood", "hold", "schedule"];
		assert.deepEqual(
			await ask(designer),
			[...defaults, ...flowTools, "web_search"].sort(),
		);
		assert.match(currentPrompt(), /Keep reports short\./);
		assert.deepEqual(await ask(reviewer), ["codemode", "show_diff"]);
		assert.match(currentPrompt(), /Keep reports short\./);
		assert.deepEqual(block(currentPrompt(), "tools"), [
			"- codemode: Run JavaScript that calls other tools",
			"Additional tools may be available.",
		]);
		await s.call("addExtensions", { project: "p", extensions: ["notes"] });
		const withNotes = [...defaults, "note", "web_search"].sort();
		assert.deepEqual(await ask(bare), withNotes);
		assert.deepEqual(await ask(reviewer), ["codemode", "show_diff"]);

		const removed = await s.call("removeExtensions", {
			project: "p",
			extensions: [
				"notes",
				"closed",
				"coding-tools",
				"codemode",
				"agents-md",
				"system-prompt",
			],
		});
		assert.equal(removed.status, 200);
		const afterRemoval = await create(s, { model: "faux/a" });
		assert.deepEqual(
			await ask(afterRemoval),
			[...defaults, "web_search"].sort(),
		);
		assert.ok(currentPrompt().startsWith(preamble), currentPrompt());
		assert.match(currentPrompt(), /Keep reports short\./);
		assert.deepEqual(await ask(reviewer), ["codemode"]);
		assert.ok(currentPrompt().startsWith(preamble), currentPrompt());
		assert.match(currentPrompt(), /Keep reports short\./);

		const addedBack = await s.call("addExtensions", {
			project: "p",
			extensions: ["notes", "closed"],
		});
		assert.equal(addedBack.status, 200);
		assert.deepEqual(await ask(afterRemoval), withNotes);
		assert.deepEqual(await ask(reviewer), ["codemode", "show_diff"]);
	} finally {
		gate.release();
		await s.close();
	}
});

test("relative workflow selection keeps the prompt built-ins and describes only offered tools", async (t) => {
	const codemodeTools = Codemode.tools ?? [];
	const codingTools = CodingTools.tools ?? [];
	const bash = codingTools.find((tool) => tool.name === "bash");
	assert.ok(bash);
	const entries = Object.fromEntries(
		["grep", "find", "ls"].map((name) => {
			const lookup = defineTool({
				name,
				description: "Look up files.",
				parameters: obj({}),
				execute: async () => ({ output: [] }),
			});
			const extension = defineExtension({
				name,
				tools: [lookup],
				sections: [{ key: "lookup", render: () => "Lookup section." }],
			});
			return [
				name,
				{
					extension,
					entry: {
						model: { provider: "faux", modelId: "a" },
						extensions: {
							add: [extension],
							remove: [
								"system-prompt",
								"agents-md",
								"codemode",
								"tau-dispatch",
							].map((name) => defineExtension({ name })),
						},
						tools: { remove: codemodeTools },
						modelTools:
							name === "ls"
								? {
										remove: [
											...codingTools.filter((tool) => tool !== bash),
											...codemodeTools,
										],
									}
								: [lookup, bash],
						instructions: "Workflow instructions.",
					},
				},
			];
		}),
	);
	const s = await start({ source: () => ({ modules: entries, failures: [] }) });
	t.after(() => s.close());
	await writeFile(join(s.home, "AGENTS.md"), "Check the project notes.\n");
	await project(s, Object.keys(entries), s.home);
	for (const name of Object.keys(entries)) {
		await t.test(name, async () => {
			const conversation = await create(s, { workflow: name });
			s.faux.setResponses([record(fauxAssistantMessage("ok"))]);
			const count = seen.length;
			assert.equal((await send(s, conversation, name)).status, 200);
			await idle(s, conversation);
			assert.equal(seen.length, count + 1);
			assert.deepEqual(
				seen.at(-1)?.tools,
				[
					"bash",
					"codemode",
					name,
					...(name === "ls" ? memoryTools : []),
				].sort(),
			);
			const prompt = currentPrompt();
			assert.ok(prompt.startsWith(preamble), prompt);
			assert.deepEqual(block(prompt, "tools"), [
				"- bash: Execute bash commands (ls, grep, find, etc.)",
				"- codemode: Run JavaScript that calls other tools",
				"Additional tools may be available.",
			]);
			assert.deepEqual(block(prompt, "rules"), [
				"- Use codemode to batch independent tool calls (Promise.allSettled), chain them, or filter large output, instead of many separate calls.",
				...generalRules,
			]);
			assert.match(
				prompt,
				/<\/rules>[\s\S]*<codemode>[\s\S]*<agents-md>[\s\S]*Check the project notes\.[\s\S]*<lookup>[\s\S]*Lookup section\.[\s\S]*<instructions>[\s\S]*Workflow instructions\./,
			);
		});
	}
});

test("the prompt describes only offered tools, in offered order", async (t) => {
	const sharedRule = "Use check_notes and write to keep notes current.";
	const checkNotes = defineTool({
		name: "check_notes",
		description: "Check notes.",
		parameters: obj({}),
		promptSnippet: "Review the project notes",
		promptGuidelines: [sharedRule],
		execute: async () => ({ output: [] }),
	});
	const write = defineTool({
		name: "write",
		description: "Write a project note.",
		parameters: obj({}),
		promptGuidelines: [sharedRule, "Use write to record a project note."],
		execute: async () => ({ output: [] }),
	});
	const hidden = defineTool({
		name: "archive_notes",
		description: "Archive notes.",
		parameters: obj({}),
		promptSnippet: "Archive completed notes",
		promptGuidelines: ["Use archive_notes for completed notes."],
		execute: async () => ({ output: [] }),
	});
	const read = CodingTools.tools?.find((tool) => tool.name === "read");
	assert.ok(read);
	const notes = defineExtension({
		name: "notes",
		tools: [checkNotes, write, hidden],
		wraps: [wrapTool(checkNotes, (tool) => ({ ...tool }))],
	});
	const s = await start({
		source: () => ({
			modules: {
				notes: {
					extension: notes,
					entry: {
						model: { provider: "faux", modelId: "a" },
						extensions: { add: [notes] },
						modelTools: [read, checkNotes, write],
					},
				},
			},
			failures: [],
		}),
	});
	t.after(() => s.close());
	await project(s, ["notes"]);
	const conversation = await create(s, { workflow: "notes" });
	s.faux.setResponses([record(fauxAssistantMessage("ok"))]);
	const count = seen.length;
	assert.equal((await send(s, conversation, "check notes")).status, 200);
	await idle(s, conversation);
	assert.equal(seen.length, count + 1);
	assert.deepEqual(seen.at(-1)?.tools, [
		"check_notes",
		"codemode",
		"read",
		"write",
	]);
	const prompt = currentPrompt();
	await t.test("snippets", () => {
		assert.deepEqual(block(prompt, "tools"), [
			"- read: Read file contents",
			"- check_notes: Review the project notes",
			"- codemode: Run JavaScript that calls other tools",
			"Additional tools may be available.",
		]);
	});
	await t.test("guidelines", () => {
		assert.deepEqual(block(prompt, "rules"), [
			"- Use read to examine files instead of cat or sed.",
			`- ${sharedRule}`,
			"- Use write to record a project note.",
			"- Use codemode to batch independent tool calls (Promise.allSettled), chain them, or filter large output, instead of many separate calls.",
			...generalRules,
		]);
	});
});

test("the prompt shows the agent working directory and reads only its current AGENTS.md", async (t) => {
	const home = await newHome();
	const cwd = join(home, "worktree");
	const model = { provider: "faux", modelId: "a" };
	const s = await start({
		home,
		source: () => ({
			modules: {
				worktree: {
					extension: defineExtension({ name: "worktree" }),
					entry: { cwd, model },
				},
				"no-cwd": {
					extension: defineExtension({ name: "no-cwd" }),
					entry: { cwd: null, model },
				},
			},
			failures: [],
		}),
	});
	t.after(() => s.close());
	const file = join(cwd, "AGENTS.md");
	await mkdir(cwd);
	await writeFile(join(home, "AGENTS.md"), "Use the parent checkout.\n");
	await project(s, ["worktree", "no-cwd"], home);
	const worktree = await create(s, { workflow: "worktree" });
	const noCwd = await create(s, { workflow: "no-cwd" });
	const prompt = async (conversation: number, input: string) => {
		s.faux.setResponses([record(fauxAssistantMessage("ok"))]);
		const count = seen.length;
		assert.equal((await send(s, conversation, input)).status, 200);
		await idle(s, conversation);
		assert.equal(seen.length, count + 1);
		return currentPrompt();
	};
	assert.doesNotMatch(await prompt(noCwd, "no cwd"), /<cwd>|AGENTS\.md/);
	const withoutFile = await prompt(worktree, "missing file");
	assert.doesNotMatch(withoutFile, /AGENTS\.md/);
	assert.ok(
		withoutFile.includes(`</rules>\n\n<cwd>\n${cwd}\n</cwd>\n\n<codemode>`),
		withoutFile,
	);

	await writeFile(file, "Use the worktree checkout.\n");
	const local = await prompt(worktree, "file written");
	assert.match(local, /Use the worktree checkout\./);
	assert.doesNotMatch(local, /Use the parent checkout\./);

	await unlink(file);
	assert.doesNotMatch(await prompt(worktree, "file removed"), /AGENTS\.md/);
});

test("a closed workflow with an exact tool list can classify a nested tool result through codemode", async (t) => {
	const transport = t.mock.method(globalThis, "fetch", async () =>
		Response.json({ answers: { relevant: { type: "noul", noul: 0.875 } } }),
	);
	const models = createModels({
		authContext: {
			env: async (name) =>
				name === "TYPESAFE_API_KEY" ? "fixture" : undefined,
			fileExists: async () => false,
		},
	});
	const faux = fauxProvider({ models: [{ id: "a" }] });
	models.setProvider(faux.provider);
	models.setProvider(typesafeProvider());
	const s = await start({
		models: { models, faux },
		source: () => ({
			modules: {
				search: {
					extension: Search,
					entry: {
						model: { provider: "faux", modelId: "a" },
						extensions: [Search],
						tools: Search.tools,
					},
				},
			},
			failures: [],
		}),
	});
	try {
		await project(s, ["search"]);
		const conversation = await create(s, { workflow: "search" });
		let result: ToolResultMessage | undefined;
		s.faux.setResponses([
			call("codemode", {
				code: `
					const results = await tools.web_search({ query: "Tau" });
					const available = await models.getAvailableOfType("classifier", "typesafe");
					const jev = available.find((model) => model.id === "jev-latest");
					const { answers } = await models.classify(jev, {
						state: { results },
						questions: {
							relevant: {
								type: "bool",
								instructions: "Did the search find results?",
								criteria: { true: "Found results", false: "Found none" },
							},
						},
					});
					text("Jev probability: " + answers.relevant.probability);
				`,
			}),
			({ messages }) => {
				result = messages.find((message) => message.role === "toolResult");
				return fauxAssistantMessage("Done.");
			},
		]);
		const submitted = await send(s, conversation, "Classify the results.");
		assert.equal(submitted.status, 200);
		await idle(s, conversation);
		assert.equal(result?.toolName, "codemode");
		assert.equal(result?.isError, false, JSON.stringify(result?.content));
		assert.match(JSON.stringify(result?.content), /Jev probability: 0\.875\b/);
		const body = transport.mock.calls[0]?.arguments[1]?.body;
		assert.equal(typeof body, "string");
		const request = JSON.parse(String(body));
		assert.equal(request.model, "jev-latest");
		assert.deepEqual(request.state, { results: "three results" });
		assert.equal(request.questions.relevant.type, "noul");
	} finally {
		await s.close();
	}
});

test("summaries keep owned conversations and omit invalid samples, even without access to the model catalog", async (t) => {
	const models = faux(["vendor/team/chat"]);
	const model = "faux/vendor/team/chat";
	const workflow = defineExtension({ name: "owners", tasks: [Due] });
	let parent: ConversationId;
	let taskId: number;
	const children: ConversationId[] = [];
	const s = await start({
		models,
		source: () => ({
			failures: [],
			modules: {
				owners: {
					extension: workflow,
					entry: async (tx: Tx) => {
						const task = await tx.createTask(
							Due,
							{},
							{
								ownership: { kind: "conversation" },
								conversationId: parent,
							},
						);
						taskId = task;
						for (const sample of [
							{ model, tokens: 0, estimated: true },
							{ model: "faux/elsewhere", tokens: 5, estimated: false },
							{ model, tokens: 7 },
						]) {
							const { id } = await tx.createConversation({
								ownership: { kind: "task", taskId: task },
							});
							children.push(id);
							Object.assign(await tx.doc(LiveDoc, id), {
								contextUsage: sample,
							});
						}
						return { extensions: [workflow] };
					},
				},
			},
		}),
	});
	t.after(() => s.close());
	await project(s, ["owners"]);
	parent = (await create(s, { model })) as ConversationId;
	assert.equal(
		(
			await s.call("setModel", {
				project: "p",
				conversation: parent,
				model,
				thinkingLevel: "off",
			})
		).status,
		200,
	);
	const unassigned = await create(s, { workflow: "owners" });
	const noLookup = () =>
		assert.fail("listing must not resolve auth or refresh catalogs");
	t.mock.method(models.models, "getAvailable", noLookup);
	t.mock.method(models.models, "getAuth", noLookup);
	t.mock.method(models.models, "refresh", noLookup);
	const rows = async () =>
		(await s.call("conversations", { project: "p" })).body.result.items;
	const summary = { state: "idle", model, thinkingLevel: "off" };
	const expected = [
		{ conversation: parent, ...summary },
		{ conversation: unassigned, state: "idle" },
		...children.map((conversation) => ({
			conversation,
			owner: { conversationId: parent, taskId },
			...summary,
		})),
	];
	assert.deepEqual(
		await rows(),
		expected.map((row) =>
			"model" in row
				? { ...row, contextUsage: { windowTokens: 128_000 } }
				: row,
		),
	);
	models.models.deleteProvider("faux");
	assert.deepEqual(await rows(), expected);
});

test("conversations pages each one's state, leaves out the event log, and its cursor survives a restart", async () => {
	const s = await start({ source: () => ({ modules, failures: [] }) });
	try {
		await project(s);
		const failed = await create(s, { model: "faux/a" });
		const running = await create(s, { workflow: "flow" });
		const quiet = await create(s, { model: "faux/a" });
		s.faux.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "no" }),
		]);
		await send(s, failed, "fail");
		await idle(s, failed);
		gate.arm();
		s.faux.setResponses([call("hold"), fauxAssistantMessage("done")]);
		await send(s, running, "hold");
		await gate.entered;
		const pages = [];
		let cursor: string | undefined;
		do {
			const page = await s.call("conversations", {
				project: "p",
				limit: 2,
				...(cursor === undefined ? {} : { cursor }),
			});
			assert.ok(page.body.result.items.length <= 2);
			pages.push(page.body.result);
			cursor = page.body.result.next;
		} while (cursor !== undefined);
		assert.ok(pages.length >= 2);
		const all = pages.flatMap((p) => p.items);
		assert.deepEqual(
			all.map(({ conversation, state, model, runFailureReason }) => [
				conversation,
				state,
				model,
				runFailureReason,
			]),
			[
				[failed, "failed", "faux/a", "model_error"],
				[running, "running", "faux/b", undefined],
				[quiet, "idle", "faux/a", undefined],
			],
		);
		const first = { body: { result: pages[0] } };
		gate.release();
		await idle(s, running);
		const again = await s.restart();
		try {
			const after = await again.call("conversations", {
				project: "p",
				cursor: first.body.result.next,
			});
			assert.deepEqual(
				after.body.result.items.map(
					(c: { conversation: number }) => c.conversation,
				),
				pages[1].items.map((c: { conversation: number }) => c.conversation),
			);
			for (const cursor of [
				"nonsense",
				Buffer.from("{}").toString("base64url"),
			]) {
				const bad = await again.call("conversations", { project: "p", cursor });
				assert.equal(bad.status, 400);
				assert.equal(bad.body.refused?.code, "bad_cursor");
			}
			const other = await again.call("history", {
				project: "p",
				conversation: quiet,
				cursor: first.body.result.next,
			});
			assert.equal(other.body.refused?.code, "bad_cursor");
		} finally {
			await again.close();
		}
	} finally {
		gate.release();
		await s.close();
	}
});

test("input is keyed by device, refuses only-if-running when idle, and steers a working run", async () => {
	const s = await start({ source: () => ({ modules, failures: [] }) });
	try {
		await project(s);
		const phone = await s.pair("phone");
		const bare = await create(s, { model: "faux/a" });
		s.faux.setResponses([
			fauxAssistantMessage("one"),
			fauxAssistantMessage("two"),
		]);
		const first = await send(s, bare, "r🚀");
		const again = await send(s, bare, "r🚀");
		const other = await send(s, bare, "r🚀", {}, phone);
		assert.equal(first.body.result.submission.requestId, "client:laptop:r🚀");
		assert.equal(first.body.result.submission.type, "input");
		assert.equal(
			again.body.result.submission.id,
			first.body.result.submission.id,
		);
		assert.notEqual(
			other.body.result.submission.id,
			first.body.result.submission.id,
		);
		assert.equal(other.body.result.submission.requestId, "client:phone:r🚀");
		await idle(s, bare);

		const count = async () =>
			(
				await s.call("history", {
					project: "p",
					conversation: bare,
					limit: 1000,
				})
			).body.result.items.length;
		const before = await count();
		const late = await send(s, bare, "late", {
			whenBusy: "steer",
			whenIdle: "reject",
		});
		assert.equal(late.status, 409);
		assert.equal(late.body.refused?.code, "idle");
		assert.equal(await count(), before);

		const designer = await create(s, { workflow: "flow" });
		gate.arm();
		seen.length = 0;
		s.faux.setResponses([
			record(call("hold")),
			record(fauxAssistantMessage("steered")),
			record(fauxAssistantMessage("followed")),
		]);
		await send(s, designer, "start");
		await gate.entered;
		await send(s, designer, "Use the existing serializer.", {
			whenBusy: "steer",
		});
		await send(s, designer, "And then this.");
		const queued = (await view(s, designer)).docs["pi.inbox"].items;
		assert.deepEqual(
			queued.map((i: { mode: string }) => i.mode),
			["steer", "followUp"],
		);
		gate.release();
		await idle(s, designer);
		assert.deepEqual(
			seen.map((r) => r.text.includes("Use the existing serializer.")),
			[false, true, true],
		);
		assert.ok(!seen[1]?.text.includes("And then this."));
	} finally {
		gate.release();
		await s.close();
	}
});

test("input and continue refuse malformed request IDs as bad requests", async (t) => {
	const s = await start();
	t.after(() => s.close());
	await project(s, []);
	const conversation = await create(s, { model: "faux/a" });
	for (const [call, fields] of [
		["input", { text: "hi" }],
		["continue", {}],
	] as const) {
		await t.test(call, async () => {
			for (const requestId of ["a\0b", "a\ud800b", "a\udc00b"]) {
				const reply = await s.call(call, {
					project: "p",
					conversation,
					requestId,
					...fields,
				});
				assert.equal(reply.status, 400, JSON.stringify(requestId));
				assert.equal(reply.body.refused?.code, "bad_request");
				assert.ok(
					reply.body.refused?.errors.some(
						(e: { path: string }) => e.path === "/requestId",
					),
				);
			}
		});
	}
});

test("continue answers a failed run and refuses a busy one, and each stop ends the run working then", async () => {
	const s = await start({ source: () => ({ modules, failures: [] }) });
	try {
		await project(s);
		const bare = await create(s, { model: "faux/a" });
		s.faux.setResponses([
			fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: "provider said no",
			}),
			fauxAssistantMessage("Fixed."),
		]);
		await send(s, bare, "fix");
		await idle(s, bare);
		assert.equal(
			(await view(s, bare)).docs["pi.live"].runFailure.reason,
			"model_error",
		);
		const resumed = await s.call("continue", {
			project: "p",
			conversation: bare,
			requestId: "c🚀",
		});
		assert.equal(resumed.body.result.submission.type, "continue");
		assert.equal(resumed.body.result.submission.requestId, "client:laptop:c🚀");
		await idle(s, bare);
		assert.equal((await view(s, bare)).docs["pi.live"].runFailure, undefined);

		s.faux.setResponses([stopped, stopped]);
		await send(s, bare, "first");
		await until(
			"run one works",
			async () => (await view(s, bare)).docs["pi.live"].run !== undefined,
		);
		const busy = await s.call("continue", {
			project: "p",
			conversation: bare,
			requestId: "c2",
		});
		assert.equal(busy.status, 409);
		assert.equal(busy.body.refused?.code, "busy");
		assert.deepEqual(
			(await s.call("stop", { project: "p", conversation: bare })).body,
			{
				result: {},
			},
		);
		assert.equal((await view(s, bare)).docs["pi.live"].run, undefined);
		await send(s, bare, "second");
		await until(
			"run two works",
			async () => (await view(s, bare)).docs["pi.live"].run !== undefined,
		);
		await s.call("stop", { project: "p", conversation: bare });
		const items = (
			await s.call("history", { project: "p", conversation: bare, limit: 100 })
		).body.result.items;
		assert.equal(
			items.filter((e: { kind: string }) => e.kind === "pi.user").length,
			3,
		);
		assert.equal((await view(s, bare)).docs["pi.live"].run, undefined);
	} finally {
		gate.release();
		await s.close();
	}
});

test("setModel changes the model and thinking level from the next request", async () => {
	const s = await start({ source: () => ({ modules, failures: [] }) });
	try {
		await project(s);
		const designer = await create(s, { workflow: "flow" });
		const unknown = await s.call("setModel", {
			project: "p",
			conversation: designer,
			model: "faux/none",
		});
		assert.equal(unknown.body.refused?.code, "unknown_model");
		gate.arm();
		seen.length = 0;
		s.faux.setResponses([
			record(call("hold")),
			record(fauxAssistantMessage("done")),
		]);
		await send(s, designer, "go");
		await gate.entered;
		const set = await s.call("setModel", {
			project: "p",
			conversation: designer,
			model: "faux/c",
			thinkingLevel: "high",
		});
		assert.deepEqual(set.body, { result: {} });
		gate.release();
		await idle(s, designer);
		assert.deepEqual(
			seen.map((r) => r.model),
			["b", "c"],
		);
		const agent = (await view(s, designer)).docs["pi.agent"];
		assert.deepEqual(agent.model, { provider: "faux", modelId: "c" });
		assert.equal(agent.thinkingLevel, "high");
		assert.deepEqual(agent.extensions, { add: ["flow"] });
		const missing = await s.call("setModel", {
			project: "p",
			conversation: 999,
			model: "faux/a",
		});
		assert.equal(missing.status, 404);
		assert.equal(missing.body.refused?.code, "unknown_conversation");
	} finally {
		gate.release();
		await s.close();
	}
});

test("the event log is read with history and timeline, and refuses every write call", async () => {
	const s = await start({ source: () => ({ modules, failures: [] }) });
	try {
		await project(s);
		const timeline = s.watch("timeline", { project: "p" });
		await timeline.until((w) => w.value !== undefined, "the timeline");
		assert.equal("name" in timeline.value, false);
		const log: number = timeline.value.conversation.id;
		for (const [name, body] of [
			["input", { text: "x", requestId: "r" }],
			["continue", { requestId: "r" }],
			["stop", {}],
			["rename", { name: "Log" }],
			["setModel", { model: "faux/a" }],
		] as const) {
			const reply = await s.call(name, {
				project: "p",
				conversation: log,
				...body,
			});
			assert.equal(reply.status, 409, name);
			assert.equal(reply.body.refused?.code, "event_log", name);
		}
		const listed = await s.call("conversations", { project: "p" });
		assert.ok(
			!listed.body.result.items.some(
				(c: { conversation: number }) => c.conversation === log,
			),
		);
		const designer = await create(s, { workflow: "flow" });
		s.faux.setResponses([
			call("ask", { key: "k" }),
			fauxAssistantMessage("asked"),
		]);
		await send(s, designer, "ask");
		await timeline.until(
			(w) =>
				w.value.entries.some((e: { kind: string }) => e.kind === "flow.asked"),
			"the event",
		);
		const event = timeline.value.entries.find(
			(e: { kind: string }) => e.kind === "flow.asked",
		);
		assert.equal(event.data.text, "Asked for a review of k.");
		assert.equal(event.data.conversation, designer);
		const history = await s.call("history", {
			project: "p",
			conversation: log,
		});
		assert.deepEqual(
			history.body.result.items.map((e: { id: number }) => e.id),
			[event.id],
		);
		timeline.close();
	} finally {
		gate.release();
		await s.close();
	}
});

test("two projects keep separate stores", async () => {
	const s = await start({ source: () => ({ modules, failures: [] }) });
	try {
		await s.call("bind", { project: "p", workdir: "/p", extensions: [] });
		await s.call("bind", { project: "q", workdir: "/q", extensions: [] });
		const inP = await create(s, { model: "faux/a" });
		const inQ = (await s.call("create", { project: "q", model: "faux/a" })).body
			.result.conversation;
		assert.equal(inP, inQ, "IDs belong to one store");
		s.faux.setResponses([fauxAssistantMessage("only in p")]);
		await send(s, inP, "hello p");
		await idle(s, inP);
		const q = await s.call("history", { project: "q", conversation: inP });
		assert.ok(!JSON.stringify(q.body).includes("hello p"));
		const p = await s.call("history", { project: "p", conversation: inP });
		assert.ok(JSON.stringify(p.body).includes("hello p"));
	} finally {
		gate.release();
		await s.close();
	}
});
