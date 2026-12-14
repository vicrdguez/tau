import assert from "node:assert/strict";
import {
	access,
	mkdir,
	readlink,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
	createModels,
	fauxAssistantMessage,
	fauxToolCall,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
	createRegistry,
	defineDoc,
	type EntryRecord,
	Harness,
	type JsonObject,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { requestAdmin } from "tau/server";
import { until } from "./journey.ts";
import { processJourney } from "./process-journey.ts";

const memoryTools = [
	"memory_decision",
	"memory_handoff",
	"memory_list",
	"memory_read",
	"memory_search",
];
const reserved = [
	"agents-md",
	"codemode",
	"coding-tools",
	"memory",
	"system-prompt",
];

// Seed the on-disk binding as written by a pre-upgrade server, not via today's bind API.
const LegacyProject = defineDoc<JsonObject>({
	kind: "tau.project",
	version: 1,
	scope: "session",
	initial: () => ({}),
	checkpointWhen: () => false,
});

function offered(request: TranscriptContext) {
	const names = new Set<string>();
	for (const message of request.messages) {
		if (message.role !== "system") continue;
		for (const tool of message.toolsRemoved ?? []) names.delete(tool.name);
		for (const tool of message.toolsAdded ?? []) names.add(tool.name);
	}
	return [...names].filter((name) => name.startsWith("memory_")).sort();
}

test("a stored binding upgrades with or without old links; Memory stays local and optional for roles", async (t) => {
	const j = await processJourney();
	t.after(() => j.close());
	const project = "p";
	const selected = { project, workdir: j.root, extensions: ["gone", "webkit"] };
	const view = { ...selected, missing: ["gone"] };
	const { project: bound } = await j.ok("bind", selected);
	assert.deepEqual(bound, view);
	const { conversation } = await j.ok("create", { project, model: "faux/a" });
	const address = { project, conversation };
	const history = (target = address) => j.ok("history", target, j.phone);
	const earlier = "Keep the teal label";
	async function submit(
		target: typeof address,
		text: string,
		done: string,
		calls: ReturnType<typeof fauxToolCall>[] = [],
	) {
		const first = j.requests.length;
		j.faux.setResponses([
			...(calls.length
				? [fauxAssistantMessage(calls, { stopReason: "toolUse" })]
				: []),
			fauxAssistantMessage(done),
		]);
		await j.ok("input", { ...target, text, requestId: done });
		let items: EntryRecord[] = [];
		await until(done, async () => {
			({ items } = await history(target));
			return JSON.stringify(items).includes(done);
		});
		return { first: j.requests[first] as TranscriptContext, items };
	}
	await submit(address, earlier, "Label agreed.");
	const saved = await history();
	await j.stop();
	const stored = {
		...selected,
		extensions: ["memory", "gone", ...reserved, "webkit"],
	};
	async function inspectBinding(write = false) {
		const h = await Harness.open(
			await openNodeSqliteStorage(
				join(j.home, "projects", project, "store.sqlite"),
			),
			{ models: createModels(), registry: createRegistry(), readOnly: !write },
			context,
		);
		try {
			if (write)
				await h.commit(
					async (tx) => Object.assign(await tx.doc(LegacyProject), stored),
					context,
				);
			return await h.snapshot(LegacyProject, context);
		} finally {
			await h.close(context);
		}
	}
	await inspectBinding(true);
	const redundant = {
		...selected,
		extensions: [...reserved, ...selected.extensions, "memory"],
	};
	async function checkBinding() {
		assert.deepEqual(await j.ok("projects", {}), { items: [view] });
		for (const input of [selected, redundant])
			assert.deepEqual(await j.ok("bind", input), {
				project: view,
				repeated: true,
			});
		for (const call of ["addExtensions", "removeExtensions"])
			assert.deepEqual(await j.ok(call, { project, extensions: reserved }), {
				project: view,
			});
		assert.deepEqual(await history(), saved);
	}
	await j.restart();
	await checkBinding();
	assert.doesNotMatch(j.stderr.join(""), /reserved/);

	const directory = join(j.home, "extensions");
	const legacy = join(j.root, "old-memory");
	const marker = join(legacy, "imported");
	await mkdir(legacy);
	await writeFile(
		join(legacy, "index.ts"),
		`import {writeFileSync} from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "ran"); export const extension = {name: "memory"};`,
	);
	for (const name of reserved)
		await symlink(
			name === "memory" ? legacy : join(j.root, "missing"),
			join(directory, name),
		);
	const reload = () => requestAdmin(j.home, { command: "extension_reload" });
	function reported(from: number) {
		const logs = j.stderr.slice(from).join("");
		return reserved.every((name) =>
			logs
				.split("\n")
				.some(
					(line) =>
						line.includes(join(directory, name)) && /reserved/i.test(line),
				),
		);
	}
	let from = j.stderr.length;
	const reloaded = await reload();
	assert.ok("reload" in reloaded);
	assert.equal(reloaded.reload.status, "applied", JSON.stringify(reloaded));
	assert.deepEqual(reloaded.reload.failures, []);
	assert.deepEqual(
		reloaded.reload.extensions.map(({ name }) => name),
		["w1", "w2", "webkit"],
	);
	await until("reload reports reserved entries", () => reported(from));
	from = j.stderr.length;
	await j.restart();
	await checkBinding();
	await until("startup reports reserved entries", () => reported(from));
	await assert.rejects(access(marker), { code: "ENOENT" });
	for (const name of reserved)
		assert.equal(
			await readlink(join(directory, name)),
			name === "memory" ? legacy : join(j.root, "missing"),
		);
	await j.stop();
	assert.deepEqual(
		await inspectBinding(),
		stored,
		"upgrade and reserved-only operations do not rewrite the stored binding",
	);
	await j.restart();

	const other = { project: "other", workdir: j.root, extensions: [] };
	assert.deepEqual(await j.ok("bind", { ...other, extensions: reserved }), {
		project: { ...other, missing: [] },
		repeated: false,
	});
	const foreign = await j.ok("create", {
		project: other.project,
		model: "faux/a",
	});
	await submit(
		{ project: other.project, ...foreign },
		"Foreign-only amber label",
		"Foreign recorded.",
	);
	const result = await submit(
		address,
		"Look up the earlier label",
		"Found it.",
		[
			fauxToolCall("memory_search", { query: '"teal label"' }),
			fauxToolCall("memory_search", { query: '"foreign-only amber"' }),
		],
	);
	assert.deepEqual(offered(result.first), memoryTools);
	const searches = result.items
		.flatMap((entry) => entry.model ?? [])
		.filter((message) => message.role === "toolResult")
		.filter((message) => message.toolName === "memory_search");
	assert.equal(searches.length, 2);
	assert.ok(searches.every((message) => !message.isError));
	assert.deepEqual(
		searches.flatMap((message) => {
			const content = message.content[0];
			assert.ok(content?.type === "text");
			return JSON.parse(content.text).hits.map(
				(hit: { from: { conversation: number }; snippet: string }) => [
					hit.from.conversation,
					hit.snippet,
				],
			);
		}),
		[[conversation, `User: ${earlier}`]],
	);

	for (const [name, selection] of Object.entries({
		open: "{}",
		"closed-extensions": "{extensions: []}",
		"closed-tools": "{tools: []}",
		"closed-model-tools": "{modelTools: []}",
	})) {
		const folder = join(directory, name);
		await mkdir(folder);
		await writeFile(
			join(folder, "index.ts"),
			`import { defineExtension } from "tau/durable";
export const extension = defineExtension({name: ${JSON.stringify(name)}});
export const entry = {...${selection}, model: {provider: "faux", modelId: "a"}};`,
		);
	}
	const broken = join(directory, "unrelated-broken");
	await writeFile(broken, "not an extension directory");
	const refused = await reload();
	assert.ok("reload" in refused);
	assert.equal(refused.reload.status, "refused");
	assert.deepEqual(
		refused.reload.failures.map(({ name }) => name),
		["unrelated-broken"],
	);
	await rm(broken);
	const applied = await reload();
	assert.ok("reload" in applied);
	assert.equal(applied.reload.status, "applied");
	const roles = [
		"open",
		"closed-extensions",
		"closed-tools",
		"closed-model-tools",
	];
	assert.deepEqual(
		(
			await j.ok("addExtensions", {
				project,
				extensions: [...reserved, ...roles],
			})
		).project,
		{ ...view, extensions: [...view.extensions, ...roles] },
	);
	for (const role of roles) {
		const created = await j.ok("create", { project, workflow: role });
		const { first } = await submit(
			{ project, ...created },
			"Check tool selection",
			`${role} done.`,
		);
		assert.deepEqual(offered(first), role === "open" ? memoryTools : [], role);
	}
});
