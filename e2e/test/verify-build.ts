import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import {
	access,
	chmod,
	cp,
	glob,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const [command, ...outputs] = process.argv.slice(2);
const names = ["claude-code", "devshell", "keel", "w1", "w2", "webkit"];
assert.ok(command, "Pass the installed tau executable.");
assert.equal(
	outputs.length,
	names.length,
	"Pass the extension source outputs in name order.",
);
const [, , keelSource, w1Source, w2Source, webkitSource] = outputs as [
	string,
	string,
	string,
	string,
	string,
	string,
];
const root = await mkdtemp(join(tmpdir(), "tau-installed-"));
const home = join(root, ".tau");
const env = {
	...process.env,
	HOME: root,
	PI_CODING_AGENT_DIR: join(root, "pi"),
};
const run = promisify(execFile);
const lib = resolve(command, "../../lib/tau");

async function post(
	url: string,
	name: string,
	body: object,
	token?: string,
	status = 200,
) {
	const response = await fetch(`${url}/v1/${name}`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			...(token ? { Authorization: `Bearer ${token}` } : {}),
		},
		body: JSON.stringify(body),
	});
	const reply = await response.json();
	assert.equal(response.status, status, JSON.stringify(reply));
	return status === 200 ? reply.result : reply.refused;
}

async function openEvents(
	url: string,
	name: string,
	body: object,
	token: string,
	signal: AbortSignal,
) {
	const response = await fetch(`${url}/v1/${name}`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${token}`,
		},
		body: JSON.stringify(body),
		signal,
	});
	if (response.status !== 200) {
		assert.equal(response.status, 200, `${name}: ${await response.text()}`);
	}
	assert.equal(response.headers.get("content-type"), "text/event-stream");
	assert.ok(response.body);
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let pending = "";
	return async () => {
		let end = pending.indexOf("\n\n");
		while (end === -1) {
			const { done, value } = await reader.read();
			assert.ok(!done, `${name} ended before the expected frame`);
			pending += decoder.decode(value, { stream: true });
			end = pending.indexOf("\n\n");
		}
		const frame = pending.slice(0, end);
		pending = pending.slice(end + 2);
		assert.ok(frame.startsWith("data: "));
		return JSON.parse(frame.slice(6)).ops;
	};
}

async function openSnapshot(url: string, body: object, token: string) {
	const stream = new AbortController();
	try {
		const readOps = await openEvents(url, "open", body, token, stream.signal);
		const ops = await readOps();
		assert.equal(ops[0][0], "r");
		return ops[0][1];
	} finally {
		stream.abort();
	}
}

async function checkCompact(
	url: string,
	target: { project: string; conversation: number },
	token: string,
	latest: { id: number },
) {
	// The scripted answers are already consumed. Only the durable user entry
	// from this follow-up is needed; no further provider response is required.
	const text = "Installed compact history payload.\n".repeat(2048);
	await post(
		url,
		"input",
		{ ...target, text, requestId: "large", whenBusy: "followUp" },
		token,
	);
	const deadline = Date.now() + 10_000;
	let large: { id: number };
	for (;;) {
		const { items } = await post(
			url,
			"history",
			{ ...target, minEntryId: latest.id + 1 },
			token,
		);
		const user = items.find(
			(item: { model?: { role: string; content: unknown }[] }) =>
				item.model?.some(
					(message) => message.role === "user" && message.content === text,
				),
		);
		if (user) {
			large = user;
			break;
		}
		assert.ok(Date.now() < deadline, "large user entry was not stored");
		await new Promise((done) => setTimeout(done, 25));
	}

	const entryView = "compact";
	const open = await openSnapshot(
		url,
		{ ...target, initialEntryLimit: 50, entryView },
		token,
	);
	const full = { type: "full", entry: latest };
	const deferred = open.entries.find(
		(slot: { id?: number }) => slot.id === large.id,
	);
	assert.ok(deferred, "compact open did not defer the large user entry");
	assert.ok(
		Number.isSafeInteger(deferred.storedBytes) && deferred.storedBytes > 65_536,
	);
	assert.deepEqual(deferred, {
		type: "deferred",
		id: large.id,
		conversationId: target.conversation,
		storedBytes: deferred.storedBytes,
	});
	assert.deepEqual(
		open.entries.find(
			(slot: { entry?: { id: number } }) => slot.entry?.id === latest.id,
		),
		full,
	);

	const compact = await post(
		url,
		"history",
		{ ...target, entryView, minEntryId: latest.id, maxEntryId: large.id },
		token,
	);
	assert.deepEqual(compact.items[0], deferred);
	assert.deepEqual(compact.items.at(-1), full);
	const expanded = await post(
		url,
		"history",
		{ ...target, minEntryId: deferred.id, maxEntryId: deferred.id },
		token,
	);
	assert.deepEqual(expanded, { items: [large] });
}

async function check(
	initial: "empty" | "writable" | "file" | "codemode" = "empty",
) {
	const fixture = join(root, "installed-codemode.ts");
	const child = spawn(
		initial === "codemode" ? process.execPath : command!,
		initial === "codemode" ? [fixture, home] : ["--port", "0"],
		{
			env,
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (chunk) => {
		stdout += String(chunk);
	});
	child.stderr.on("data", (chunk) => {
		stderr += String(chunk);
	});
	try {
		const deadline = Date.now() + 60_000;
		while (!stdout.includes("listening")) {
			assert.equal(child.exitCode, null, stderr);
			assert.ok(
				Date.now() < deadline,
				`installed tau did not start: ${stderr}`,
			);
			await new Promise((done) => setTimeout(done, 10));
		}
		process.stdout.write(stdout);
		const url = /http:\/\/127\.0\.0\.1:\d+/.exec(stdout)?.[0];
		assert.ok(url);
		const device = "phone";
		const paired = await run(command!, ["device", "pair", device], { env });
		const code = /[0-9A-Z]{4}-[0-9A-Z]{4}/.exec(paired.stdout)?.[0];
		assert.ok(code);
		const { token } = await post(url, "pair", { code });
		assert.deepEqual(
			(await post(url, "extensions", {}, token)).items.map(
				(item: { name: string }) => item.name,
			),
			initial === "writable" ? ["w2"] : [],
			stderr,
		);
		if (initial === "codemode") {
			const project = "smoke";
			await post(
				url,
				"bind",
				{ project, workdir: root, extensions: [] },
				token,
			);
			const model = "faux/smoke";
			const { conversation } = await post(
				url,
				"create",
				{ project, model },
				token,
			);
			const target = { project, conversation };
			const thinkingLevel = "low";
			await post(url, "setModel", { ...target, model, thinkingLevel }, token);
			await post(
				url,
				"input",
				{
					...target,
					text: "Run the smoke script",
					requestId: "smoke",
				},
				token,
			);
			const deadline = Date.now() + 10_000;
			let latest: { id: number };
			let usedTokens: number;
			for (;;) {
				const { items } = await post(url, "history", target, token);
				type Message = {
					role: string;
					toolName?: string;
					content?: { text?: string }[];
					usage?: { totalTokens: number };
				};
				const messages = (items as { model?: Message[] }[]).flatMap(
					(item) => item.model ?? [],
				);
				const memory = messages.find(
					(message) =>
						message.role === "toolResult" && message.toolName === "memory_list",
				);
				const final = messages.find(
					(message) =>
						message.role === "assistant" &&
						message.content?.[0]?.text === "Done",
				);
				if (
					final &&
					memory &&
					JSON.stringify(items).includes("codemode-smoke=42")
				) {
					const result = memory.content?.[0]?.text;
					assert.ok(result);
					const list = JSON.parse(result);
					assert.equal(list.current, conversation);
					assert.deepEqual(
						list.rows.find(
							(row: { conversation: number }) =>
								row.conversation === conversation,
						),
						{ conversation, preview: "Run the smoke script" },
					);
					assert.ok(final.usage && final.usage.totalTokens > 0);
					usedTokens = final.usage.totalTokens;
					latest = items[0];
					assert.equal(typeof latest.id, "number");
					break;
				}
				assert.ok(
					Date.now() < deadline,
					`installed Tau did not return the script output: ${JSON.stringify(items)}`,
				);
				await new Promise((done) => setTimeout(done, 25));
			}
			process.stdout.write(
				"default conversation with no installed extensions ran built-in memory_list and codemode: codemode-smoke=42\n",
			);
			const initialOpen = await openSnapshot(
				url,
				{ ...target, initialEntryLimit: 0 },
				token,
			);
			assert.equal(initialOpen.before, latest.id);
			assert.deepEqual(initialOpen.entries, []);
			assert.deepEqual(initialOpen.docs["pi.agent"].model, {
				provider: "faux",
				modelId: "smoke",
			});
			const { items } = await post(url, "conversations", { project }, token);
			const summary = items.find(
				(item: { conversation: number }) => item.conversation === conversation,
			);
			assert.ok(summary, "expected the scripted conversation in the list");
			assert.equal(summary.model, model, "listed model assignment");
			assert.equal(
				summary.thinkingLevel,
				thinkingLevel,
				"listed thinking level",
			);
			assert.deepEqual(summary.contextUsage, {
				windowTokens: 128_000, // Default window of the installed faux model.
				usedTokens,
				estimated: false,
			});
			await checkCompact(url, target, token, latest);
			return;
		}
		if (initial === "file") {
			assert.ok(stderr.includes(join(home, "extensions")), stderr);
			assert.match(stderr, /not a folder/);
			process.stdout.write(
				"extensions path is a file; reported on stderr; extensions []\n",
			);
			return;
		}
		if (initial === "writable") {
			assert.equal(stderr, "");
			process.stdout.write(
				"extensions mode 0777; copied W2 files mode 0664; loaded w2\n",
			);
			return;
		}
		process.stdout.write("empty extensions []\n");
		for (const [i, name] of names.entries()) {
			const output = outputs[i]!;
			await access(join(output, "index.ts"));
			for await (const file of glob("**/*.{js,mjs,cjs}", {
				cwd: output,
				exclude: ["node_modules/**"],
			}))
				assert.fail(`extension ships JavaScript: ${file}`);
			await symlink(output, join(home, "extensions", name));
		}
		const added = await run(command!, ["extension", "reload"], { env });
		assert.equal(
			added.stdout.split("\n").filter((line) => line.startsWith("added "))
				.length,
			names.length,
			added.stdout,
		);
		process.stdout.write(added.stdout);
		const {
			items: [claudeCode, devshell, ...items],
		} = await post(url, "extensions", {}, token);
		assert.equal(claudeCode.name, "claude-code");
		assert.equal(devshell.name, "devshell");
		assert.equal(devshell.workflow, false);
		assert.equal(devshell.schema.type, "object");
		assert.equal(devshell.schema.additionalProperties, false);
		assert.equal(devshell.schema.properties.shell.type, "string");
		assert.ok(!devshell.schema.required?.includes("shell"));
		{
			assert.deepEqual(
				items.map((item: any) => [item.name, item.workflow]),
				[
					["keel", true],
					["w1", true],
					["w2", true],
					["webkit", false],
				],
				stderr,
			);
			assert.deepEqual(
				items
					.filter((item: any) => item.name !== "webkit")
					.map((item: any) =>
						item.name === "keel"
							? item.schema.required
									.filter(
										(key: string) =>
											!("default" in item.schema.properties[key]),
									)
									.sort()
							: item.schema.required,
					),
				[
					["coordinator", "designer", "verifier", "worker"],
					["designer", "implementer", "reviewer", "base"],
					["model"],
				],
			);
			assert.ok(
				items.every(
					(item: any) =>
						item.schema.type === "object" &&
						item.schema.additionalProperties === false,
				),
			);
			for (const [name, property] of Object.entries<{ format?: string }>(
				items[0].schema.properties,
			)) {
				if (!["base", "trunk", "max_workers", "sweep_minutes"].includes(name))
					assert.equal(property.format, "model", `keel option ${name}`);
			}
			assert.equal(items[1].schema.properties.designer.format, "model");
			assert.equal(items[2].schema.properties.model.format, "model");
			assert.equal(items[3].schema.properties.exaApiKey.format, "secret");
			assert.equal(items[3].schema.properties.tavilyApiKey.format, "secret");
			assert.equal(items[3].schema.properties.provider.default, "auto");
			process.stdout.write(
				"loaded keel, w1, w2, webkit with options schemas\n",
			);
			const bound = await post(
				url,
				"bind",
				{
					project: "p",
					workdir: root,
					extensions: ["devshell", "w2", "webkit"],
				},
				token,
			);
			assert.deepEqual(bound.project.missing, []);
			const target = { project: "p", extension: "devshell" };
			const shellOptions = async () =>
				(await post(url, "options", { project: "p" }, token)).items.find(
					(item: { extension: string }) => item.extension === "devshell",
				);
			assert.deepEqual((await shellOptions()).value, {});
			assert.deepEqual(
				(
					await post(
						url,
						"setOptions",
						{ ...target, patch: { shell: "backend" } },
						token,
					)
				).value,
				{ shell: "backend" },
			);
			assert.equal(
				(
					await post(
						url,
						"setOptions",
						{ ...target, patch: { shell: "../unsafe" } },
						token,
						409,
					)
				).code,
				"bad_options",
			);
			assert.deepEqual((await shellOptions()).value, { shell: "backend" });
			process.stdout.write(
				"installed devshell loaded with optional, validated shell selection\n",
			);
			const projects = await post(url, "projects", {}, token);
			assert.deepEqual(projects.items[0].missing, []);
			const { items: models } = await post(url, "models", {}, token);
			const model = models[0]?.model;
			assert.ok(model, "expected an installed chat model for W2");
			await post(
				url,
				"setOptions",
				{
					project: "p",
					extension: "w2",
					patch: { model },
				},
				token,
			);
			assert.equal(
				(await post(url, "projectActivity", {}, undefined, 401)).code,
				"unauthorized",
			);
			const activity = new AbortController();
			try {
				const readOps = await openEvents(
					url,
					"projectActivity",
					{},
					token,
					activity.signal,
				);
				const ops = await readOps();
				const { epoch, stamps } = ops[0][1];
				assert.deepEqual(ops, [["r", { epoch, stamps }]]);
				assert.deepEqual(Object.keys(stamps), ["p"]);
				assert.ok(typeof epoch === "string" && epoch.length > 0);
				assert.ok(typeof stamps.p === "string" && stamps.p.length > 0);

				const created = await post(
					url,
					"create",
					{ project: "p", workflow: "w2" },
					token,
				);
				assert.equal(typeof created.conversation, "number");
				const change = await readOps();
				const stamp = change[0][2];
				assert.deepEqual(change, [["s", ["stamps", "p"], stamp]]);
				assert.ok(typeof stamp === "string" && stamp.length > 0);
				assert.notEqual(stamp, stamps.p);
			} finally {
				activity.abort();
			}
			process.stdout.write(
				"project missing []; W2 conversation created without a model call\n",
			);
		}
		const changed = join(root, "changed-w2");
		await cp(w2Source, changed, { recursive: true, dereference: false });
		await chmod(changed, 0o777);
		const prose = join(changed, "agent.md");
		await chmod(prose, 0o664);
		await writeFile(
			prose,
			(await readFile(prose, "utf8")) + "\nRELOADED-MARKDOWN.\n",
		);
		await rm(join(home, "extensions", "w2"));
		await symlink(changed, join(home, "extensions", "w2"));
		const replaced = await run(command!, ["extension", "reload"], { env });
		assert.match(replaced.stdout, /^replaced devshell; projects: p$/m);
		assert.match(replaced.stdout, /^replaced w2; projects: p$/m);
		process.stdout.write(replaced.stdout);
		const models = await post(url, "models", {}, token);
		assert.ok(
			models.items.some((item: { model: string }) =>
				item.model.startsWith("claude-code/"),
			),
		);
		const listed = await run(command!, ["device", "list"], { env });
		assert.match(listed.stdout, new RegExp(device));
		process.stdout.write("models HTTP 200; paired device listed\n");
	} catch (error) {
		console.error("Installed verifier failed.", error, { stdout, stderr });
		throw error;
	} finally {
		if (child.exitCode === null && child.signalCode === null) {
			const exit = once(child, "exit", { signal: AbortSignal.timeout(60_000) });
			child.kill("SIGTERM");
			const [code, signal] = await exit;
			assert.equal(code, 0, stderr);
			assert.equal(signal, null);
			process.stdout.write("SIGTERM exit 0\n");
		}
	}
}

try {
	assert.deepEqual((await readdir(lib)).sort(), [
		"core",
		"node_modules",
		"package.json",
	]);
	assert.ok(
		(await readdir(join(lib, "core", "dist", "src"))).includes("server.js"),
	);
	for await (const file of glob("**/*", {
		cwd: resolve(command, "../.."),
		exclude: ["**/node_modules", "**/node_modules/**"],
	})) {
		assert.ok(!file.endsWith(".md"), `core ships prose: ${file}`);
		assert.ok(
			!file.endsWith(".ts") || file.endsWith(".d.ts"),
			`core ships TypeScript source: ${file}`,
		);
		if (!/\.(?:js|json)$/.test(file)) continue;
		assert.doesNotMatch(
			await readFile(resolve(command, "../..", file), "utf8"),
			/tau-claude-code|tau-devshell|tau-wf-keel|tau-memory|tau-w1|tau-w2|tau-webkit/,
			file,
		);
	}
	await cp(
		new URL("./installed-codemode.ts", import.meta.url),
		join(root, "installed-codemode.ts"),
	);
	await mkdir(join(root, "node_modules"));
	await symlink(join(lib, "core"), join(root, "node_modules/tau"));
	await symlink(
		join(lib, "node_modules/@earendil-works"),
		join(root, "node_modules/@earendil-works"),
	);
	const directory = join(home, "extensions");
	await check("codemode");
	await rm(home, { recursive: true });
	await mkdir(directory, { recursive: true });
	await chmod(directory, 0o777);
	await check();
	await rm(home, { recursive: true });
	await mkdir(directory, { recursive: true });
	await chmod(directory, 0o777);
	const copied = join(directory, "w2");
	await cp(w2Source, copied, { recursive: true });
	await chmod(copied, 0o775);
	for await (const file of glob("**/*.{ts,md}", { cwd: copied }))
		await chmod(join(copied, file), 0o664);
	await check("writable");
	await rm(home, { recursive: true });
	await mkdir(home);
	await writeFile(directory, "");
	await check("file");
	for (const file of [
		"build",
		"designer",
		"fix",
		"implementer",
		"retry",
		"review",
		"reviewer",
		"revise",
	])
		assert.ok(
			(await readFile(join(w1Source, `${file}.md`), "utf8")).length > 0,
		);
	assert.ok((await readFile(join(w2Source, "agent.md"), "utf8")).length > 0);
	for (const file of [
		"agents/designer",
		"principles/prove-it-works",
		"playbooks/architect/rationale-template",
	])
		assert.ok(
			(await readFile(join(keelSource, "prose", `${file}.md`), "utf8")).length >
				0,
		);
	assert.match(
		await readFile(join(webkitSource, "LICENSE"), "utf8"),
		/Nico Bailon/,
	);
	assert.match(
		await readFile(join(webkitSource, "UPSTREAM.md"), "utf8"),
		/4af1a7f7757d450ba0afefe2d98737384dc9a9b4/,
	);
	const nativeTools = JSON.parse(
		await readFile(join(webkitSource, "native-tools.json"), "utf8"),
	);
	for (const tool of ["git", "curl"] as const) {
		assert.match(nativeTools[tool], /^\/nix\/store\//);
		const version = await run(nativeTools[tool], ["--version"], {
			env: { ...env, PATH: "" },
		});
		assert.ok(version.stdout.length > 0);
	}
	const extraction = await run(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`
		import assert from "node:assert/strict";
		for (const name of ["linkedom", "@mozilla/readability", "turndown", "defuddle/node", "p-limit", "unpdf", "unpdf/pdfjs"])
			await import(name);
		const { fetchPages } = await import("./extract.ts");
		const body = "<html><head><title>Installed artifact</title></head><body><article><h1>Installed artifact</h1><p>" + "INSTALLED-EXTRACTION-MARKER The installed parser reads this source text. ".repeat(25) + "</p></article></body></html>";
		const settings = { provider: "auto", fallbackProviders: "", hostedExtraction: false, timeoutMs: 60000, maxResponseBytes: 5242880 };
		const result = await fetchPages({ urls: ["https://example.com/article"], mode: "readable", forceClone: false, redirects: "follow" }, {
			settings, signal: new AbortController().signal, now: () => Date.now(), endpoints: {},
			http: { request: async () => ({ url: "https://example.com/article", status: 200, headers: { "content-type": "text/html" }, body: new TextEncoder().encode(body) }) },
		});
		assert.equal(result.items[0].status, "ok", JSON.stringify(result.items));
		assert.equal(result.documents[0].extractor, "readability");
		assert.match(result.documents[0].text, /INSTALLED-EXTRACTION-MARKER/);
		process.stdout.write("installed webkit extracts HTML and resolves all lazy extraction dependencies\\n");
	`,
		],
		{ cwd: webkitSource, env },
	);
	process.stdout.write(extraction.stdout);
	process.stdout.write(
		"extension source, notices, upstream guide and native tools installed\n",
	);
} finally {
	await rm(root, { recursive: true, force: true });
}
