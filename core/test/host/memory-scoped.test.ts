import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import {
	fauxAssistantMessage,
	fauxToolCall,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
	defineDoc,
	defineExtension,
	defineTool,
} from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { Flow } from "./extensions.js";
import { newHome, type Running, start } from "./helpers.js";

const memory = (name: string, args = {}) =>
	fauxToolCall(`memory_${name}`, args);

async function turn(
	s: Running,
	address: object,
	requestId: string,
	...calls: ReturnType<typeof fauxToolCall>[]
) {
	let first: TranscriptContext | undefined;
	let last: TranscriptContext | undefined;
	const finished = `Finished ${requestId}.`;
	s.faux.setResponses([
		(ctx) => {
			first = ctx;
			return fauxAssistantMessage(calls, { stopReason: "toolUse" });
		},
		(ctx) => {
			last = ctx;
			return fauxAssistantMessage(finished);
		},
	]);
	const live = s.watch("open", address);
	try {
		const reply = await s.call("input", {
			...address,
			requestId,
			text: "Check the recorded history.",
		});
		assert.equal(reply.status, 200, JSON.stringify(reply.body));
		await live.until((w) => JSON.stringify(w.value ?? {}).includes(finished));
		const results = calls.map((call) => {
			const m = last?.messages.findLast(
				(m) => m.role === "toolResult" && m.toolCallId === call.id,
			);
			assert.ok(m?.role === "toolResult", call.name);
			return {
				error: Boolean(m.isError),
				text: m.content
					.map((part) => (part.type === "text" ? part.text : ""))
					.join(""),
			};
		});
		return { first, results };
	} finally {
		live.close();
	}
}

function page(result: { error: boolean; text: string } | undefined) {
	assert.ok(result);
	assert.equal(result.error, false, result.text);
	assert.ok(Buffer.byteLength(result.text) <= 8192);
	return JSON.parse(result.text);
}

const marker = "\u0001".repeat(190);
const long = `shared ${marker} ${"🦉\u0001".repeat(900)}`;
const privateDoc = defineDoc<{ secret: string }>({
	kind: "memory.fixture.private",
	version: 1,
	scope: "session",
	initial: () => ({ secret: "" }),
	checkpointWhen: () => false,
});
const seed = defineTool({
	name: "seed_memory",
	description: "Seed readable and private fixture records.",
	parameters: obj({}),
	async execute(_args, api, c) {
		await api.commit(async (tx) => {
			(await tx.doc(privateDoc)).secret = "secret-document";
			for (let i = 0; i < 7; i++) {
				await tx.appendEntry(api.conversationId, {
					kind: "fixture.memory",
					data: { text: `${long} #${i}`, secret: "secret-data" },
					model: [
						fauxAssistantMessage([
							{ type: "thinking", thinking: "secret-thinking" },
							fauxToolCall("draw", { value: "secret-argument" }),
						]),
						{
							role: "toolResult",
							toolName: "draw",
							toolCallId: "draw",
							content: [
								{ type: "image", mimeType: "image/png", data: "secret-image" },
							],
							details: { value: "secret-detail" },
							isError: false,
							timestamp: 0,
						},
					],
				});
			}
		}, c);
		return { output: [] };
	},
});
const flow = defineExtension({ ...Flow, tools: [...(Flow.tools ?? []), seed] });
const closed = defineExtension({ name: "closed" });

// This drives actual model and nested tool calls through startServer, not a fake History port.
test("@tau Memory qualifies live project history without lending access to project roles", async (t) => {
	const home = await newHome();
	const account = path.join(home, "account");
	await mkdir(account);
	await mkdir(path.join(home, "projects", "unbound"), { recursive: true });
	const previous = process.env.HOME;
	process.env.HOME = account;
	let close: (() => Promise<void>) | undefined;
	t.after(async () => {
		try {
			await close?.();
		} finally {
			if (previous === undefined) delete process.env.HOME;
			else process.env.HOME = previous;
			await rm(home, { recursive: true, force: true });
		}
	});
	const s = await start({
		home,
		source: () => ({
			modules: {
				flow: { extension: flow },
				closed: {
					extension: closed,
					entry: { model: { provider: "faux", modelId: "a" }, extensions: [] },
				},
			},
			failures: [],
		}),
	});
	close = s.close;
	const get = async (name: string, body = {}) => {
		const reply = await s.call(name, body);
		assert.equal(reply.status, 200, JSON.stringify(reply.body));
		return reply.body.result;
	};
	const { project, conversation } = await get("serverChat");
	const address = { project, conversation };
	await get("setModel", { ...address, model: "faux/a" });
	const query = `"${marker}"`;
	const alpha = "a".repeat(63);
	const beta = "beta";
	const preBind = await turn(
		s,
		address,
		"before-bind",
		memory("search", { project: alpha, query }),
	);
	assert.equal(preBind.results[0]?.error, true);
	const decision = "flow:shared#1";
	const note = `Alpha owner: ${"hard constraint ".repeat(250)}`;
	const prepare = async (project: string, choice: string, text: string) => {
		await get("bind", {
			project,
			workdir: account,
			extensions: ["flow", "closed"],
		});
		const { conversation } = await get("create", { project, model: "faux/a" });
		const chat = { project, conversation };
		await turn(
			s,
			chat,
			`seed-${project}`,
			fauxToolCall("ask", { key: "shared" }),
		);
		const {
			decision: { basis },
		} = await get("decision", { project, decision });
		await get("answer", {
			project,
			decision,
			basis,
			choice,
			annotations: [{ text }],
		});
		return { chat, basis: { ...chat, entry: basis } };
	};
	const a = await prepare(alpha, "revise", note);
	const b = await prepare(beta, "approve", "Beta owner: another agreement");
	assert.equal(a.chat.conversation, b.chat.conversation);
	assert.equal(a.basis.entry, b.basis.entry);
	await turn(s, a.chat, "seed-entries", fauxToolCall("seed_memory", {}));
	for (let i = 0; i < 10; i++)
		await get("create", { project: alpha, model: "faux/a" });

	const cross = await turn(
		s,
		address,
		"scoped-memory",
		memory("list", { project: alpha }),
		memory("search", { ...a.chat, query }),
		memory("search", { ...b.chat, query }),
		memory("search", { project: "unbound", query }),
		memory("search", { query: '"Beta owner"' }),
		memory("decision", { project: alpha, id: decision }),
		memory("decision", { project: beta, id: decision }),
		memory("search", { project: beta, query: '"Beta owner"' }),
		fauxToolCall("codemode", {
			code: `text(await tools.memory_search({project: "beta", query: '"Beta owner"'}))`,
		}),
	);
	const [
		listing,
		search,
		empty,
		unavailable,
		self,
		alphaDecision,
		betaDecision,
		answerSearch,
		nested,
	] = cross.results;
	assert.equal(unavailable?.error, true);
	assert.match(unavailable.text, /not available/i);
	assert.doesNotMatch(unavailable.text, /store holds no Project|store\.sqlite/);
	assert.deepEqual(page(empty), { project: beta, hits: [], next: null });
	assert.deepEqual(page(self), { project: "@tau", hits: [], next: null });
	const listed = page(listing);
	assert.equal(listed.project, alpha);
	assert.equal(
		listed.current,
		undefined,
		"a project ID is not @tau's current conversation",
	);
	assert.equal(listed.rows.length, 10);
	assert.deepEqual(listed.next, {
		project: alpha,
		before: listed.rows.at(-1).conversation,
	});
	const found = page(search);
	assert.equal(found.project, alpha);
	assert.equal(found.hits.length, 6);
	assert.ok(
		found.hits.every(
			({ from }: { from: { project: string; conversation: number } }) =>
				from.project === alpha && from.conversation === a.chat.conversation,
		),
	);
	const from = found.hits[0].from;
	assert.deepEqual(found.next, {
		...a.chat,
		query,
		before: found.hits.at(-1).from.entry,
	});
	const d = page(alphaDecision);
	assert.equal(d.project, alpha);
	assert.equal(d.status, "answered");
	assert.deepEqual(d.basis, a.basis);
	assert.ok(d.next && d.next.project === alpha && d.next.id === decision);
	assert.match(d.text, /^Choice: revise\n/);
	const other = page(betaDecision);
	assert.equal(other.project, beta);
	assert.deepEqual(other.basis, b.basis);
	assert.match(other.text, /^Choice: approve\n.*Beta owner: another agreement/);
	assert.equal(page(answerSearch).hits[0].from.project, beta);
	assert.equal(nested?.error, false, nested?.text);
	assert.match(nested.text, /Beta owner: another agreement/);

	const continued = await turn(
		s,
		address,
		"continue-pages",
		memory("list", listed.next),
		memory("search", found.next),
		memory("read", from),
		memory("decision", d.next),
		memory("read", other.basis),
		memory("search", { project: alpha, query: "secret-document" }),
	);
	const [list2, search2, read, d2, basis, privateSearch] =
		continued.results.map(page);
	assert.equal(list2.project, alpha);
	assert.ok(
		list2.rows.some(
			(row: { conversation: number }) =>
				row.conversation === a.chat.conversation,
		),
	);
	assert.equal(list2.next, null);
	assert.equal(search2.project, alpha);
	assert.equal(search2.hits.length, 1);
	assert.ok(search2.hits[0].from.entry < found.next.before);
	assert.equal(search2.next, null);
	assert.equal(read.project, alpha);
	assert.ok(
		read.next && read.next.project === alpha && read.next.entry === from.entry,
	);
	assert.equal(d2.project, alpha);
	assert.ok((d.text + d2.text).includes(note));
	assert.equal(d2.next, null);
	assert.equal(basis.project, beta);
	assert.match(
		basis.rows[0].text,
		/Design v1:[\s\S]*Beta owner: another agreement/,
	);
	assert.deepEqual(privateSearch.hits, []);
	const finish = await turn(
		s,
		address,
		"finish-read",
		memory("read", read.next),
	);
	const resumed = page(finish.results[0]);
	assert.equal(resumed.project, alpha);
	assert.equal(resumed.rows[0].offset, read.next.offset);
	const prose = [...read.rows, ...resumed.rows]
		.filter((row) => row.entry === from.entry)
		.map((row) => row.text)
		.join("");
	assert.equal(
		prose,
		`${long.slice(from.offset)} #6\n\nAssistant: Call draw\n\nTool draw: [image]`,
	);
	assert.doesNotMatch(
		[...cross.results, ...continued.results, ...finish.results]
			.map((r) => r.text)
			.join("\n"),
		/secret-(document|data|thinking|argument|image|detail)/,
	);

	const isolation = () => [
		memory("decision", { project: beta, id: decision }),
		fauxToolCall("codemode", {
			code: `text(await tools.memory_read(${JSON.stringify(other.basis)}))`,
		}),
	];
	const local = await turn(
		s,
		a.chat,
		"local-isolation",
		...isolation(),
		memory("decision", { id: decision }),
	);
	assert.equal(local.results[0]?.error, true);
	assert.doesNotMatch(local.results[1]?.text ?? "", /Beta owner/);
	assert.match(page(local.results[2]).text, /^Choice: revise\n/);
	const closedChat = {
		project: alpha,
		...(await get("create", { project: alpha, workflow: "closed" })),
	};
	const restricted = await turn(
		s,
		closedChat,
		"closed-isolation",
		...isolation(),
	);
	assert.equal(restricted.results[0]?.error, true);
	assert.match(restricted.results[1]?.text ?? "", /memory_read/);
	assert.doesNotMatch(
		restricted.results[1]?.text ?? "",
		/Alpha owner|Beta owner/,
	);
	assert.doesNotMatch(
		JSON.stringify(
			restricted.first?.messages.filter((m) => m.role === "system"),
		),
		/"name":"memory_\w+"/,
	);
});
