import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { BACKGROUND_CONTEXT as ctx } from "tau/chord";
import {
	Codemode,
	CodingTools,
	createRegistry,
	type Extension,
	type JsonObject,
	MemoryStorage,
	NodeExecutionEnv,
} from "tau/durable";
import {
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	openStore,
} from "tau/testing";
import { extension, options } from "../src/index.ts";

const bash = (command: string, args: JsonObject = {}) =>
	fauxToolCall("bash", { command, ...args });
const nested = (code: string) => fauxToolCall("codemode", { code });

async function project(t: TestContext, extension: Extension) {
	const registry = createRegistry();
	for (const ext of [CodingTools, Codemode, extension]) registry.install(ext);
	const provider = fauxProvider();
	const models = createModels();
	models.setProvider(provider.provider);
	const { harness } = await openStore(
		new MemoryStorage(),
		{
			registry,
			models,
			settings: () => ({ extensions: [CodingTools, Codemode, extension] }),
			env: ({ cwd }) => {
				assert.ok(cwd);
				return new NodeExecutionEnv({ cwd });
			},
		},
		ctx,
	);
	t.after(() => harness.close(ctx));
	harness.resume();
	const chat = (cwd: string, extensions?: readonly Extension[]) =>
		harness.createConversation(
			{
				ownership: { kind: "ownerless" },
				agent: {
					model: {
						provider: provider.provider.id,
						modelId: provider.getModel().id,
					},
					cwd,
					...(extensions === undefined ? {} : { extensions }),
				},
			},
			ctx,
		);
	const submit = async (
		conversation: Awaited<ReturnType<typeof chat>>,
		...calls: ReturnType<typeof fauxToolCall>[]
	) => {
		provider.setResponses([
			...(calls.length
				? [fauxAssistantMessage(calls, { stopReason: "toolUse" })]
				: []),
			fauxAssistantMessage("Done"),
			fauxAssistantMessage("Done"), // Two conversations can be completing concurrently.
		]);
		return conversation.submit({ type: "input", content: "Run Bash" }, ctx);
	};
	const run = async (
		conversation: Awaited<ReturnType<typeof chat>>,
		...calls: ReturnType<typeof fauxToolCall>[]
	) => {
		const before = (await conversation.entries({}, 1, undefined, ctx)).items[0]
			?.id;
		await (await submit(conversation, ...calls)).wait(ctx);
		return (await conversation.context(ctx)).entries
			.filter(({ id }) => before === undefined || id > before)
			.flatMap(({ model }) => model ?? [])
			.filter((msg) => msg.role === "toolResult")
			.map((msg) => ({
				...msg,
				text: msg.content
					.map((block) => (block.type === "text" ? block.text : ""))
					.join(""),
			}));
	};
	return { chat, submit, run, registry, harness };
}

function only<T>([item, ...rest]: readonly T[]): T {
	assert.ok(
		item !== undefined && rest.length === 0,
		"expected exactly one result",
	);
	return item;
}

const check = `printf '%s|%s|%s' "$DEVSHELL_VALUE" "\${TAU_DEVSHELL_UNSET-unset}" "$(command -v nix)"`;
const secret = "do-not-show-this-activation-value";

async function fixture(t: TestContext) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "tau-devshell-")));
	const bin = join(root, "bin");
	const nix = join(bin, "nix");
	const oldPath = process.env.PATH;
	const oldValue = process.env.TAU_DEVSHELL_UNSET;
	process.env.PATH = [bin, oldPath].join(delimiter);
	process.env.TAU_DEVSHELL_UNSET = "host";
	t.after(async () => {
		if (oldPath === undefined) delete process.env.PATH;
		else process.env.PATH = oldPath;
		if (oldValue === undefined) delete process.env.TAU_DEVSHELL_UNSET;
		else process.env.TAU_DEVSHELL_UNSET = oldValue;
		await rm(root, { recursive: true, force: true });
	});
	await mkdir(bin);
	await writeFile(
		nix,
		`#!${process.execPath}
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const argv = process.argv.slice(2);
if (argv[0] === '--version') { console.log('nix fixture'); process.exit(0); }
if (argv[0] !== 'develop') process.exit(2);
if (!argv.includes('--no-write-lock-file')) writeFileSync('flake.lock', 'unwanted change');
const command = argv.findIndex((arg) => arg === '-c' || arg === '--command');
const ref = argv.slice(1, command).find((arg) => !arg.startsWith('--')) ?? '.';
const shell = ref.split('#')[1] ?? 'default';
const read = (path) => existsSync(path) ? readFileSync(path, 'utf8') : '';
const value = [read('flake.nix'), read('flake.lock') || 'missing', shell].join(':');
appendFileSync('activations', value + '\\n');
console.log('stdout hook chatter ${secret}');
console.error('stderr hook chatter ${secret}');
if (existsSync('fail')) process.exit(17);
if (existsSync('no-overlap')) {
  writeFileSync('in-flight', '', { flag: 'wx' });
  process.on('exit', () => require('node:fs').unlinkSync('in-flight'));
}
const deadline = Date.now() + 10_000;
setTimeout(() => {
  const timer = setInterval(() => {
    if (existsSync('hold')) {
      if (Date.now() > deadline) process.exit(18);
      return;
    }
    clearInterval(timer);
    const env = { ...process.env, DEVSHELL_VALUE: value, DEVSHELL_PRIVATE: 'line\\nquote="a=b"', DEVSHELL_EMPTY: '', PATH: '' };
    delete env.TAU_DEVSHELL_UNSET;
    const run = spawnSync(argv[command + 1], argv.slice(command + 2), { stdio: ['ignore', 'inherit', 'inherit', 3], env });
    process.exit(run.status ?? 3);
  }, 5);
}, Number(read('delay')));
`,
		{ mode: 0o755 },
	);
	const flake = join(root, "project with spaces");
	await mkdir(flake);
	await writeFile(join(flake, "flake.nix"), "v1");
	const put = (name: string, value: string) =>
		writeFile(join(flake, name), value);
	const remove = (name: string) => rm(join(flake, name));
	const activations = async (cwd = flake) => {
		try {
			return (await readFile(join(cwd, "activations"), "utf8"))
				.trim()
				.split("\n");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		}
	};
	return { root, flake, nix, put, remove, activations };
}

async function until(check: () => Promise<boolean>) {
	const deadline = performance.now() + 5_000;
	while (!(await check())) {
		assert.ok(performance.now() < deadline, "waiting for fixture activation");
		await setTimeout(10);
	}
}

test("direct and nested Bash share cold activation, keeping outputs, fresh cwd and exports", async (t) => {
	const f = await fixture(t);
	const p = await project(t, extension);
	const chat = await p.chat(f.flake);
	await f.put("hold", "");
	const release = (async () => {
		await until(async () => (await f.activations()).length > 0);
		await setTimeout(50);
		await f.remove("hold");
	})();
	const direct = `${check}; printf '\\ncommand-err\\n' >&2; cd /; export DEVSHELL_VALUE=changed; exit 7`;
	const results = await p.run(
		chat,
		bash(direct),
		nested(`
		const one = command => tools.bash({command});
		const results = await Promise.all([one(${JSON.stringify(check)}), one(${JSON.stringify(`printf '%s:%s:%s' "$PWD" "\${DEVSHELL_EMPTY-empty-missing}" "$DEVSHELL_PRIVATE"`)})]);
		text(JSON.stringify(results));
	`),
	);
	await release;
	assert.deepEqual(await f.activations(), ["v1:missing:default"]);
	await assert.rejects(readFile(join(f.flake, "flake.lock")), {
		code: "ENOENT",
	});
	const wanted = `v1:missing:default|unset|${f.nix}`;
	const directResult = only(results.filter((msg) => msg.toolName === "bash"));
	assert.equal(directResult.isError, true);
	assert.match(directResult.text, /command-err/);
	assert.ok(directResult.text.includes(wanted), directResult.text);
	assert.match(JSON.stringify(directResult), /exited with code 7/i);
	const nestedResult = only(
		results.filter((msg) => msg.toolName === "codemode"),
	);
	assert.ok(nestedResult.text.includes(wanted), nestedResult.text);
	assert.ok(
		nestedResult.text.includes(
			JSON.stringify(`${f.flake}::line\nquote="a=b"`).slice(1, -1),
		),
		nestedResult.text,
	);
	assert.match(nestedResult.text, /"exitCode":0/);
	assert.doesNotMatch(JSON.stringify(results), new RegExp(secret));
	const again = only(await p.run(chat, bash(`pwd; ${check}`)));
	assert.equal(again.text, `${f.flake}\n${wanted}`);
	assert.deepEqual(await f.activations(), ["v1:missing:default"]);
	assert.equal(
		only(await p.run(chat, bash("nix --version"))).text.trim(),
		"nix fixture",
	);
	assert.equal(process.env.TAU_DEVSHELL_UNSET, "host");
	assert.ok(
		(await chat.context(ctx)).messages.some(
			(m) =>
				m.role === "assistant" &&
				m.content.some(
					(part) =>
						part.type === "toolCall" && part.arguments.command === direct,
				),
		),
	);
});

test("only agents offered Bash receive the devshell prompt and argument", async (t) => {
	const f = await fixture(t);
	const p = await project(t, extension);
	const configured = await p.chat(f.flake);
	await p.run(configured);
	const offered = (await configured.context(ctx)).messages.find(
		(m) => m.role === "system",
	);
	assert.match(offered?.sections?.devshell ?? "", /directly/);
	assert.match(
		JSON.stringify(offered?.toolsAdded?.find(({ name }) => name === "bash")),
		/"devshell"/,
	);
	const filtered = await p.chat(f.flake);
	await filtered.configure({ tools: [] }, ctx);
	await p.run(filtered);
	const hidden = (await filtered.context(ctx)).messages.find(
		(m) => m.role === "system",
	);
	assert.equal(hidden?.sections?.devshell, undefined);
	assert.deepEqual(await f.activations(), []);
});

test("cache refreshes for flake, lock and option changes; host bypasses and reload discards", async (t) => {
	const f = await fixture(t);
	const p = await project(t, extension);
	const chat = await p.chat(f.flake);
	const run = async (args = {}) => only(await p.run(chat, bash(check, args)));
	assert.equal((await run()).text, `v1:missing:default|unset|${f.nix}`);
	await f.put("flake.nix", "v2");
	assert.match((await run()).text, /^v2:missing:default\|/);
	await f.put("flake.lock", "lock1");
	assert.match((await run()).text, /^v2:lock1:default\|/);
	await f.put("flake.lock", "lock2");
	assert.match((await run()).text, /^v2:lock2:default\|/);
	await f.remove("flake.lock");
	assert.match((await run()).text, /^v2:missing:default\|/);
	await p.harness.commit((tx) => options.set(tx, { shell: "backend" }), ctx);
	assert.match((await run()).text, /^v2:missing:backend\|/);
	assert.equal((await run({ devshell: "host" })).text, `|host|${f.nix}`);
	assert.doesNotMatch(
		(await run({ devshell: "typo" })).text,
		/v2:missing:backend\|/,
	);
	assert.equal((await run({ devshell: "typo" })).isError, true);
	assert.match(
		(await run({ devshell: "reload" })).text,
		/^v2:missing:backend\|/,
	);
	p.registry.install(extension);
	assert.match((await run()).text, /^v2:missing:backend\|/);
	assert.deepEqual(await f.activations(), [
		"v1:missing:default",
		"v2:missing:default",
		"v2:lock1:default",
		"v2:lock2:default",
		"v2:missing:default",
		...Array(3).fill("v2:missing:backend"),
	]);
	await p.harness.commit(
		(tx) => options.set(tx, { shell: "../../bad#name" }),
		ctx,
	);
	assert.equal((await run()).isError, true);
	assert.equal((await run({ devshell: "host" })).text, `|host|${f.nix}`);
	assert.equal((await f.activations()).length, 8);
});

test("cache separates projects sharing the same checkout and Git linked worktrees", async (t) => {
	const f = await fixture(t);
	const worktree = join(f.flake, ".git", "keel", "linked");
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd: f.flake, stdio: "pipe" });
	git("init", "-q");
	git("add", "flake.nix");
	git(
		"-c",
		"user.name=Tau",
		"-c",
		"user.email=tau@example.test",
		"commit",
		"-qm",
		"flake",
	);
	git("worktree", "add", "--detach", worktree);
	const sub = join(worktree, "sub");
	await mkdir(sub);
	await writeFile(join(worktree, "flake.nix"), "linked");
	const a = await project(t, extension);
	const b = await project(t, extension);
	const first = await a.chat(f.flake);
	const second = await a.chat(sub);
	const other = await b.chat(f.flake);
	assert.equal(
		only(await a.run(first, bash(check))).text,
		`v1:missing:default|unset|${f.nix}`,
	);
	assert.equal(
		only(await a.run(second, bash(`pwd; ${check}`))).text,
		`${sub}\nlinked:missing:default|unset|${f.nix}`,
	);
	assert.equal(
		only(await b.run(other, bash(check))).text,
		`v1:missing:default|unset|${f.nix}`,
	);
	assert.equal(
		only(await a.run(first, bash(check))).text,
		`v1:missing:default|unset|${f.nix}`,
	);
	assert.deepEqual(await f.activations(), [
		"v1:missing:default",
		"v1:missing:default",
	]);
	assert.deepEqual(await f.activations(worktree), ["linked:missing:default"]);
	await rm(join(worktree, "flake.nix"));
	const missing = only(
		await a.run(second, bash(": > ran", { devshell: "reload" })),
	);
	assert.equal(missing.isError, true);
	assert.match(missing.text, /No flake\.nix/);
	await assert.rejects(readFile(join(sub, "ran")), { code: "ENOENT" });
	assert.equal(
		only(await a.run(first, bash(check))).text,
		`v1:missing:default|unset|${f.nix}`,
	);
	assert.deepEqual(await f.activations(), [
		"v1:missing:default",
		"v1:missing:default",
	]);
	await writeFile(join(worktree, "flake.nix"), "linked");
	assert.equal(
		only(await a.run(second, bash(check))).text,
		`linked:missing:default|unset|${f.nix}`,
	);
	assert.deepEqual(await f.activations(worktree), [
		"linked:missing:default",
		"linked:missing:default",
	]);
	const closed = await a.chat(f.flake, [CodingTools, Codemode]);
	assert.equal(only(await a.run(closed, bash(check))).text, `|host|${f.nix}`);
});

for (const duringReload of [false, true])
	test(`new inputs wait for an older activation${duringReload ? " across registry replacement" : ""}`, async (t) => {
		const f = await fixture(t);
		const p = await project(t, extension);
		const first = await p.chat(f.flake);
		const second = await p.chat(f.flake);
		await f.put("hold", "");
		await f.put("no-overlap", "");
		const older = p.run(first, bash(check));
		await until(async () => (await f.activations()).length === 1);
		await f.put("flake.nix", "v2");
		if (duringReload) p.registry.install(extension);
		const newer = p.run(second, bash(check));
		await until(async () =>
			(await second.context(ctx)).messages.some(
				(m) =>
					m.role === "assistant" &&
					m.content.some((part) => part.type === "toolCall"),
			),
		);
		await setTimeout(250);
		await f.remove("hold");
		await older;
		assert.match(only(await newer).text, /^v2:missing:default\|/);
		assert.match(
			only(await p.run(first, bash(check))).text,
			/^v2:missing:default\|/,
		);
		assert.deepEqual(await f.activations(), [
			"v1:missing:default",
			"v2:missing:default",
		]);
	});

test("failed activation runs no command or stale snapshot, hides its chatter and retries", async (t) => {
	const f = await fixture(t);
	const p = await project(t, extension);
	const chat = await p.chat(f.flake);
	const command = "printf ran > command-ran";
	await f.put("fail", "");
	const expectFailure = async (shell: string, args = {}) => {
		const failed = only(await p.run(chat, bash(command, args)));
		assert.equal(failed.isError, true);
		assert.ok(
			failed.text.includes(`nix develop --no-write-lock-file ${shell}`),
			failed.text,
		);
		assert.match(failed.text, /exit(?:ed with)? (?:code|status) 17/i);
		assert.ok(failed.text.includes(f.nix), failed.text);
		assert.match(failed.text, /"devshell":"host"/);
		assert.doesNotMatch(JSON.stringify(failed), new RegExp(secret));
		await assert.rejects(readFile(join(f.flake, "command-ran")), {
			code: "ENOENT",
		});
	};
	await expectFailure(".");
	await f.remove("fail");
	await p.harness.commit((tx) => options.set(tx, { shell: "backend" }), ctx);
	assert.match(
		only(await p.run(chat, bash(check))).text,
		/^v1:missing:backend\|/,
	);
	await f.put("fail", "");
	await expectFailure(".#backend", { devshell: "reload" });
	await expectFailure(".#backend");
	await f.remove("fail");
	await f.remove("flake.nix");
	const missing = only(await p.run(chat, bash(command)));
	assert.equal(missing.isError, true);
	assert.match(missing.text, /flake\.nix/);
	assert.equal(
		only(await p.run(chat, bash(command, { devshell: "host" }))).isError,
		false,
	);
	assert.equal(await readFile(join(f.flake, "command-ran"), "utf8"), "ran");
});

test("timing out one cold waiter does not cancel another, and activation spends command time", async (t) => {
	const f = await fixture(t);
	const p = await project(t, extension);
	const chat = await p.chat(f.flake);
	await f.put("delay", "450");
	const results = await p.run(
		chat,
		bash(": > short-ran", { timeout: 0.22 }),
		nested(`
		text(JSON.stringify(await tools.bash({command: ${JSON.stringify(check)}, timeout: 3})));
	`),
	);
	const short = only(results.filter((msg) => msg.toolName === "bash"));
	assert.equal(short.isError, true);
	assert.match(short.text, /timed? out/i);
	assert.match(
		only(results.filter((msg) => msg.toolName === "codemode")).text,
		/v1:missing:default\|unset\|/,
	);
	await assert.rejects(readFile(join(f.flake, "short-ran")), {
		code: "ENOENT",
	});
	assert.equal((await f.activations()).length, 1);
	const charged = only(
		await p.run(
			chat,
			bash(
				`printf started; '${process.execPath}' -e 'setTimeout(() => {}, 700)'; : > late-ran`,
				{ devshell: "reload", timeout: 1 },
			),
		),
	);
	assert.equal(charged.isError, true);
	assert.match(charged.text, /started/);
	assert.match(charged.text, /timed? out/i);
	await assert.rejects(readFile(join(f.flake, "late-ran")), { code: "ENOENT" });
});

test("aborting during activation does not run the cancelled command or poison a surviving waiter", async (t) => {
	const f = await fixture(t);
	const p = await project(t, extension);
	const first = await p.chat(f.flake);
	const second = await p.chat(f.flake);
	await f.put("hold", "");
	const stopped = await p.submit(first, bash(": > aborted-ran"));
	await until(async () => (await f.activations()).length === 1);
	const survivor = p.run(second, bash(check));
	// Wait for the second run to have recorded its call before cancelling the first.
	await until(async () =>
		(await second.context(ctx)).messages.some(
			(m) =>
				m.role === "assistant" &&
				m.content.some((part) => part.type === "toolCall"),
		),
	);
	await first.abort(ctx);
	await stopped.wait(ctx);
	await f.remove("hold");
	assert.match(only(await survivor).text, /^v1:missing:default\|unset\|/);
	await assert.rejects(readFile(join(f.flake, "aborted-ran")), {
		code: "ENOENT",
	});
	assert.equal((await f.activations()).length, 1);
});

test("nested Bash keeps its exit-code and spill contract without capturing activation output in the spill", async (t) => {
	const f = await fixture(t);
	const p = await project(t, extension);
	const chat = await p.chat(f.flake);
	const cmd = `for ((i=0;i<2500;i++)); do echo command-line; done; printf END; exit 12`;
	const result = only(
		await p.run(
			chat,
			nested(`
		const {output, fullOutputPath, exitCode, truncated} = await tools.bash({command: ${JSON.stringify(cmd)}});
		text('BASH_RESULT=' + JSON.stringify({fullOutputPath, exitCode, truncated, tail: output.slice(-3)}));
	`),
		),
	);
	const visible = /BASH_RESULT=(\{[^\n]*\})/.exec(result.text)?.[1];
	assert.ok(visible, result.text);
	const { fullOutputPath, exitCode, truncated, tail } = JSON.parse(visible);
	t.after(() => rm(fullOutputPath, { force: true }));
	assert.equal(exitCode, 12);
	assert.equal(truncated, true);
	assert.equal(tail, "END");
	assert.doesNotMatch(result.text, new RegExp(secret));
	const spilled = await readFile(fullOutputPath, "utf8");
	assert.equal(spilled, `${"command-line\n".repeat(2500)}END`);
});
