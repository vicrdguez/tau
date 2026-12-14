import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { type TestContext, test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
	fauxAssistantMessage,
	fauxToolCall,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import type {
	ToolExecutionApi,
	ToolExecutionResult,
} from "@earendil-works/pi-durable";
import { loadExtensions } from "../../src/host/extensions.js";
import { Projects } from "../../src/host/projects.js";
import { StructuralQueue } from "../../src/host/structural.js";
import { workflowRecordsTool } from "../../src/host/workflow-records.js";
import { faux, newHome, type Running, start, until } from "./helpers.js";
import {
	bulletin,
	privateDoc,
	rawError,
	secret,
} from "./observation-fixture.js";

async function tempAccount(t: TestContext) {
	const root = await newHome();
	const account = path.join(root, "account");
	await mkdir(account);
	await writeFile(
		path.join(account, "AGENTS.md"),
		"Account fixture instructions.",
	);
	const previous = process.env.HOME;
	process.env.HOME = account;
	t.after(() => {
		if (previous === undefined) delete process.env.HOME;
		else process.env.HOME = previous;
	});
	return { root, home: path.join(root, "data"), account };
}

async function get(server: Running, name: string, body = {}) {
	const reply = await server.call(name, body);
	assert.equal(reply.status, 200, JSON.stringify(reply.body));
	return reply.body.result;
}

async function turn(
	server: Running,
	addr: object,
	requestId: string,
	calls: ReturnType<typeof fauxToolCall>[],
) {
	let first: TranscriptContext | undefined;
	let last: TranscriptContext | undefined;
	server.faux.setResponses([
		(ctx) => {
			first = ctx;
			return fauxAssistantMessage(calls, { stopReason: "toolUse" });
		},
		(ctx) => {
			last = ctx;
			return fauxAssistantMessage(`finished ${requestId}`);
		},
	]);
	await get(server, "input", {
		...addr,
		requestId,
		text: "Inspect the current records.",
	});
	const live = server.watch("open", addr);
	try {
		await live.until((w) =>
			JSON.stringify(w.value ?? {}).includes(`finished ${requestId}`),
		);
		const results = last?.messages
			.filter((message) => message.role === "toolResult")
			.slice(-calls.length);
		assert.ok(results);
		assert.equal(results.length, calls.length);
		return {
			first,
			results: results.map((r) => ({
				error: Boolean(r.isError),
				text: outputText(r.content),
			})),
		};
	} finally {
		live.close();
	}
}

function outputText(output: ToolExecutionResult["output"]) {
	return Array.isArray(output)
		? output.map((part) => (part?.type === "text" ? part.text : "")).join("")
		: "";
}

function read(result: { error: boolean; text: string } | undefined) {
	assert.ok(result);
	assert.equal(result.error, false, result.text);
	return JSON.parse(result.text);
}

const observe = (kind: string, args = {}) =>
	fauxToolCall("project_observations", { query: { kind, ...args } });
const records = (kind: string, args = {}) =>
	fauxToolCall("workflow_records", { query: { kind, ...args } });
const destinations = (kind: string, args = {}) =>
	fauxToolCall("destinations", { query: { kind, ...args } });

test("@tau offers bounded observations and destinations with no extensions or bound projects", async (t) => {
	const { root, home } = await tempAccount(t);
	const server = await start({ home, excludeModels: ["faux/b*"] });
	t.after(async () => {
		await server.close();
		await rm(root, { recursive: true, force: true });
	});
	const { project, conversation } = await get(server, "serverChat");
	const addr = { project, conversation };
	await get(server, "setModel", { ...addr, model: "faux/a" });
	const { first, results } = await turn(server, addr, "empty-views", [
		observe("projects"),
		destinations("projects"),
		destinations("models"),
		records("views", { project: "missing" }),
		observe("projects", { limit: 51 }),
	]);
	assert.deepEqual(results.slice(0, 3).map(read), [
		{ items: [] },
		{ items: [] },
		{ items: ["faux/a", "faux/c"] },
	]);
	assert.match(results[3]?.text ?? "", /not available/i);
	assert.equal(results[3]?.error, true);
	assert.equal(results[4]?.error, true);
	const system = JSON.stringify(
		first?.messages.filter((m) => m.role === "system"),
	);
	assert.match(system, /Account fixture instructions/);
	const offered =
		first?.messages.flatMap((m) =>
			m.role === "system" ? (m.toolsAdded ?? []) : [],
		) ?? [];
	for (const name of [
		"project_observations",
		"destinations",
		"workflow_records",
		"send",
	]) {
		assert.match(system, new RegExp(name));
		const tool = offered.find((tool) => tool.name === name);
		assert.ok(tool && "type" in tool.parameters);
		assert.equal(tool.parameters.type, "object"); // Some providers strip unions at the schema root.
	}
	assert.doesNotMatch(system, /"name":"seed_bulletin"/);
});

test("@tau reads live selections, safe projections and qualified records, then stops offering a removed view", async (t) => {
	const { root, home, account } = await tempAccount(t);
	let current: unknown = bulletin;
	const models = faux(["a"]);
	await mkdir(path.join(home, "projects", "unbound"), { recursive: true });
	const server = await start({
		home,
		models,
		source: () => ({
			modules: {
				bulletin: current,
				unused: { extension: { name: "unused" }, entry: {} },
			},
			failures: [],
		}),
	});
	t.after(async () => {
		await server.close();
		await rm(root, { recursive: true, force: true });
	});
	const { project, conversation } = await get(server, "serverChat");
	const addr = { project, conversation };
	await get(server, "setModel", { ...addr, model: "faux/a" });
	const workdir = path.join(root, "repo");
	await mkdir(workdir);
	await get(server, "bind", {
		project: "alpha",
		workdir,
		extensions: ["bulletin", "missing"],
	});
	await get(server, "bind", {
		project: "beta",
		workdir: account,
		extensions: [],
	});
	const created = await get(server, "create", {
		project: "alpha",
		workflow: "bulletin",
	});
	await get(server, "rename", {
		project: "alpha",
		conversation: created.conversation,
		name: "Bulletin run",
	});
	const seeded = await turn(
		server,
		{ project: "alpha", ...created },
		"seed-bulletin",
		[fauxToolCall("seed_bulletin", { headline: "First issue" })],
	);
	const ref = { project: "alpha", workflow: "bulletin", key: "issue:1" };
	assert.deepEqual(read(seeded.results[0]).ref, ref);
	const betaChat = await get(server, "create", {
		project: "beta",
		model: "faux/a",
	});
	await get(server, "rename", {
		project: "beta",
		conversation: betaChat.conversation,
		name: "Unrelated beta run",
	});
	await until(
		"fault terminal",
		async () =>
			(await get(server, "faults", { project: "alpha" })).items.length > 0,
	);
	const alpha = { project: "alpha" };
	const workflow = { ...alpha, workflow: "bulletin" };
	const { results } = await turn(server, addr, "inspect-projects", [
		observe("projects", { limit: 2 }),
		observe("catalogue", alpha),
		observe("config", { ...alpha, extension: "bulletin" }),
		observe("conversations", alpha),
		observe("conversations", { project: "beta" }),
		observe("decisions", alpha),
		observe("faults", alpha),
		destinations("projects"),
		destinations("workflows", alpha),
		destinations("workflows", { project: "beta" }),
		records("views", alpha),
		records("list", { ...workflow, limit: 1 }),
		records("list", { ...workflow, project: "beta" }),
	]);
	for (const hidden of [
		secret,
		rawError,
		privateDoc,
		"its store holds no Project",
	])
		assert.ok(
			results.every((r) => !r.text.includes(hidden)),
			hidden,
		);
	const [
		projects,
		catalogue,
		config,
		conversations,
		betaConversations,
		decisions,
		faults,
		names,
		workflows,
		betaWorkflows,
		views,
		list,
	] = results.slice(0, -1).map(read);
	assert.deepEqual(projects.items, [
		{ project: "alpha", cwd: workdir, status: "open" },
		{ project: "beta", cwd: account, status: "open" },
	]);
	assert.deepEqual(catalogue.items, [
		{ extension: "bulletin", status: "loaded", selected: true, workflow: true },
		{
			extension: "missing",
			status: "missing",
			selected: true,
			workflow: false,
		},
		{ extension: "unused", status: "loaded", selected: false, workflow: true },
	]);
	assert.deepEqual(config, {
		extension: "bulletin",
		value: {
			label: "invalid",
			key: true,
			channels: ["email", "web"],
			display: { prefix: "Updates" },
		},
		valid: false,
	});
	assert.deepEqual(
		conversations.items.map(
			({ conversation, state, name, model }: Record<string, unknown>) => ({
				conversation,
				state,
				name,
				model,
			}),
		),
		[{ ...created, state: "idle", name: "Bulletin run", model: "faux/a" }],
	);
	assert.deepEqual(
		betaConversations.items.map(
			({ conversation, name }: Record<string, unknown>) => ({
				conversation,
				name,
			}),
		),
		[{ ...betaChat, name: "Unrelated beta run" }],
	);
	assert.deepEqual(decisions.items, [
		{
			id: "bulletin-next#1",
			title: "Publish again?",
			requestedAt: 123,
			...created,
		},
	]);
	assert.equal(faults.items.length, 1);
	assert.equal(faults.items[0].conversation, created.conversation);
	assert.equal(faults.items[0].kind, "bulletin.fault");
	assert.deepEqual(names, { items: ["alpha", "beta"] });
	assert.deepEqual(workflows, { items: ["bulletin"] });
	assert.deepEqual(betaWorkflows, { items: [] });
	assert.deepEqual(views, {
		items: [{ workflow: "bulletin", description: "Published bulletin issues" }],
	});
	assert.deepEqual(list, {
		items: [{ key: "issue:1", summary: "First issue", ref }],
		next: "issue:2-bookmark",
	});
	assert.equal(results.at(-1)?.error, true);
	assert.doesNotMatch(results.at(-1)?.text ?? "", /First issue/);
	const follow = (
		await turn(server, addr, "follow-pages", [
			observe("projects", { cursor: projects.next }),
			records("list", { ...workflow, limit: 1, cursor: list.next }),
			records("detail", { ...ref, key: "1" }),
			records("detail", { ...ref, key: "broken" }),
			records("list", { ...workflow, limit: 1, cursor: "oversize" }),
			records("detail", { ...ref, key: "long" }),
		])
	).results;
	assert.deepEqual(read(follow[0]), {
		items: [{ project: "unbound", status: "unavailable" }],
	});
	assert.deepEqual(read(follow[1]), {
		items: [{ key: "issue:2", summary: "Second issue" }],
	});
	assert.deepEqual(read(follow[2]), {
		key: "1",
		text: "First issue (reads: 0, filing recovered: true)",
		ref,
	});
	for (const item of follow.slice(3, 5)) {
		assert.equal(item.error, true);
		assert.doesNotMatch(item.text, new RegExp(`${privateDoc}|${rawError}`));
	}

	let detail = read(follow[5]);
	let complete = detail.text;
	assert.equal(detail.text.length < 9000, true);
	assert.deepEqual(detail.ref, { ...ref, key: "issue:long" });
	for (let i = 0; detail.next !== undefined; i++) {
		assert.ok(i < 10, "detail must advance and terminate");
		const next = await turn(server, addr, `detail-page-${i}`, [
			records("detail", { ...ref, key: "long", offset: detail.next }),
		]);
		detail = read(next.results[0]);
		assert.equal(detail.text.length < 9000, true);
		complete += detail.text;
	}
	assert.equal(complete, `${"🌊".repeat(9000)}\nLast line`);

	const {
		workflowView: _view,
		startFromReference: _start,
		...replacement
	} = bulletin;
	current = replacement;
	const reloaded = await server.server.reload();
	assert.ok("result" in reloaded);
	assert.equal(reloaded.result.status, "applied");
	const gone = (
		await turn(server, addr, "reloaded-views", [
			records("views", alpha),
			records("detail", ref),
			destinations("workflows", alpha),
		])
	).results;
	assert.deepEqual(read(gone[0]), { items: [] });
	assert.equal(gone[1]?.error, true);
	assert.deepEqual(read(gone[2]), { items: ["bulletin"] });
});

test("the project-scoped records registration cannot address another selected project", async (t) => {
	const home = await newHome();
	const { models } = faux();
	const source = () => ({ modules: { bulletin }, failures: [] });
	const { catalogue } = await loadExtensions(source, models);
	const projects = new Projects({ home, source, models }, catalogue, {
		structural: new StructuralQueue(),
		excludesModel: () => false,
	});
	const structural = new StructuralQueue();
	t.after(async () => {
		await structural.close();
		await projects.close();
		await rm(home, { recursive: true, force: true });
	});
	for (const project of ["alpha", "beta"]) {
		const bound = await projects.bind(
			{ project, workdir: home, extensions: ["bulletin"] },
			catalogue,
		);
		assert.ok("result" in bound);
	}
	const tool = workflowRecordsTool(
		{ projects, structural },
		{ project: "alpha" },
	);
	const api = {} as ToolExecutionApi; // The read tool does not take authority from the invocation API.
	assert.deepEqual(
		read({
			error: false,
			text: outputText(
				(
					await tool.execute(
						{ query: { kind: "views", project: "alpha" } },
						api,
						context,
					)
				).output,
			),
		}),
		{
			items: [
				{ workflow: "bulletin", description: "Published bulletin issues" },
			],
		},
	);
	for (const args of [
		{ kind: "views", project: "beta" } as const,
		{ kind: "list", project: "beta", workflow: "bulletin" } as const,
		{
			kind: "detail",
			project: "beta",
			workflow: "bulletin",
			key: "issue:1",
		} as const,
	]) {
		const denied = await tool.execute({ query: args }, api, context);
		assert.equal(denied.isError, true);
		assert.doesNotMatch(outputText(denied.output), /bulletin issues/);
	}
});
