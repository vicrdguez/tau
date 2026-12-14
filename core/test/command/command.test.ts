import assert from "node:assert/strict";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const tau = path.join(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../src/command/main.js",
);
const running: ChildProcess[] = [];
after(() => {
	for (const child of running) child.kill("SIGKILL");
});

async function home() {
	const dir = await mkdtemp(path.join(tmpdir(), "tau-command-"));
	return {
		HOME: dir,
		PI_CODING_AGENT_DIR: path.join(dir, "pi"),
		PATH: process.env.PATH ?? "",
	};
}
function run(env: NodeJS.ProcessEnv, args: string[]) {
	return new Promise<{ code: number; stdout: string; stderr: string }>(
		(resolve) => {
			execFile(
				process.execPath,
				[tau, ...args],
				{ env, timeout: 5000 },
				(error, stdout, stderr) => {
					resolve({
						code: error === null ? 0 : Number(error.code ?? 1),
						stdout,
						stderr,
					});
				},
			);
		},
	);
}
async function serve(env: NodeJS.ProcessEnv, args: string[] = []) {
	const child = spawn(process.execPath, [tau, "--port", "0", ...args], {
		env,
		stdio: ["ignore", "pipe", "pipe"],
	});
	running.push(child);
	let stdout = "";
	let stderr = "";
	child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
		stdout += chunk;
	});
	child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
		stderr += chunk;
	});
	for (let i = 0; i < 500 && !stdout.includes("listening"); i++) {
		if (child.exitCode !== null) assert.fail(`tau exited: ${stderr}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	const url = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(stdout)?.[1];
	assert.ok(url, stdout);
	assert.ok(!url.endsWith(":0"));
	return { child, url, output: () => ({ stdout, stderr }) };
}
function post(url: string, name: string, body: object, token?: string) {
	return fetch(`${url}/v1/${name}`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
		},
		body: JSON.stringify(body),
	}).then(async (r) => ({ status: r.status, body: await r.json() }));
}
async function pair(env: NodeJS.ProcessEnv, url: string, device: string) {
	const issued = await run(env, ["device", "pair", device]);
	assert.equal(issued.code, 0, issued.stderr);
	const code = /[0-9A-Z]{4}-[0-9A-Z]{4}/.exec(issued.stdout)?.[0];
	assert.ok(code, issued.stdout);
	const paired = await post(url, "pair", { code });
	return paired.body.result.token as string;
}

function proxied(url: string, token: string, host: string, origin?: string) {
	return new Promise<number>((resolve, reject) => {
		http
			.request(
				`${url}/v1/projects`,
				{
					method: "POST",
					headers: {
						Host: host,
						Authorization: `Bearer ${token}`,
						...(origin === undefined ? {} : { Origin: origin }),
					},
				},
				(response) => {
					response.resume();
					resolve(response.statusCode ?? 0);
				},
			)
			.on("error", reject)
			.end("{}");
	});
}

test("tau starts on ~/.tau at an ephemeral port, and the device commands reach it through the admin socket", async () => {
	const env = await home();
	await mkdir(path.join(env.HOME, ".tau", "projects", "Bad"), {
		recursive: true,
	});
	const server = await serve(env, ["--allow-host", "tau.example.ts.net"]);
	try {
		assert.match(server.output().stderr, /skipped Bad/);
		const socket = await stat(path.join(env.HOME, ".tau", "admin.sock"));
		assert.equal(socket.mode & 0o777, 0o600);
		const token = await pair(env, server.url, "phone");
		assert.equal((await post(server.url, "projects", {}, token)).status, 200);
		assert.equal(await proxied(server.url, token, "tau.example.ts.net"), 200);
		assert.equal(await proxied(server.url, token, "other.example"), 401);
		const listed = await run(env, ["device", "list"]);
		assert.equal(listed.code, 0);
		assert.match(listed.stdout, /phone/);
		assert.ok(!listed.stdout.includes(token.split(".")[2] ?? "-"));
		const revoked = await run(env, ["device", "revoke", "phone"]);
		assert.equal(revoked.code, 0, revoked.stderr);
		assert.equal(
			(await post(server.url, "projects", {}, token)).body.refused.code,
			"unauthorized",
		);
		assert.match((await run(env, ["device", "list"])).stdout, /phone.*revoked/);
		const again = await run(env, ["device", "pair", "phone"]);
		assert.equal(again.code, 1);
		assert.match(again.stderr, /already used/);
	} finally {
		server.child.kill("SIGKILL");
		await once(server.child, "exit");
	}
});

test("an allowedHosts-only config keeps a paired client connected after its launch flags are removed", async () => {
	const env = await home();
	const tauHome = path.join(env.HOME, ".tau");
	await mkdir(tauHome);
	await writeFile(
		path.join(tauHome, "config.json"),
		JSON.stringify({ allowedHosts: ["proxy.example"] }),
	);
	const first = await serve(env, ["--allow-host", "temporary.example"]);
	let token: string;
	try {
		token = await pair(env, first.url, "phone");
		assert.equal(await proxied(first.url, token, "temporary.example"), 200);
		assert.equal(await proxied(first.url, token, "proxy.example"), 200);
	} finally {
		first.child.kill("SIGTERM");
		await once(first.child, "exit");
	}
	const second = await serve(env);
	try {
		assert.equal(
			await proxied(
				second.url,
				token,
				"proxy.example",
				"https://proxy.example",
			),
			200,
		);
		assert.equal(await proxied(second.url, token, "temporary.example"), 401);
		assert.equal(
			await proxied(
				second.url,
				token,
				"proxy.example",
				"https://other.example",
			),
			401,
		);
	} finally {
		second.child.kill("SIGTERM");
		await once(second.child, "exit");
	}
});

test("tau refuses to start with invalid config and names the file and invalid key", async () => {
	const env = await home();
	const tauHome = path.join(env.HOME, ".tau");
	await mkdir(tauHome);
	const config = path.join(tauHome, "config.json");
	for (const [contents, problem] of [
		["{", /Invalid JSON/],
		['{"allowedHosts":[42]}', /allowedHosts.*array of strings/],
		['{"excludeModels":"anthropic/*"}', /excludeModels.*array of strings/],
		['{"excludeModels":["anthropic/*",42]}', /excludeModels.*array of strings/],
		['{"contextWindows":[500000]}', /contextWindows.*positive integer/],
		['{"contextWindows":{"openai/gpt":0}}', /contextWindows.*positive integer/],
		[
			'{"contextWindows":{"openai/gpt":1.5}}',
			/contextWindows.*positive integer/,
		],
		[
			'{"contextWindows":{"openai/gpt":"500000"}}',
			/contextWindows.*positive integer/,
		],
	] as const) {
		await writeFile(config, contents);
		const result = await run(env, ["--port", "0"]);
		assert.equal(result.code, 1, result.stderr);
		assert.ok(result.stderr.includes(config), result.stderr);
		assert.match(result.stderr, problem);
		assert.doesNotMatch(result.stdout, /listening/);
	}
});

test("the command's real model source answers models over HTTP with isolated pi logins", async () => {
	const env = await home();
	const server = await serve(env);
	try {
		const token = await pair(env, server.url, "phone");
		for (let i = 0; i < 3; i++) {
			const reply = await post(server.url, "models", {}, token);
			assert.equal(reply.status, 200, JSON.stringify(reply.body));
			assert.ok(Array.isArray(reply.body.result.items));
		}
	} finally {
		server.child.kill("SIGTERM");
		const [code] = await once(server.child, "exit");
		assert.equal(code, 0, server.output().stderr);
	}
});

test("an excludeModels-only config hides models from the command's HTTP list", async () => {
	const env = await home();
	await mkdir(env.PI_CODING_AGENT_DIR);
	await writeFile(
		path.join(env.PI_CODING_AGENT_DIR, "auth.json"),
		JSON.stringify({ anthropic: { type: "api_key", key: "fixture-key" } }),
	);
	const first = await serve(env);
	let token: string;
	try {
		token = await pair(env, first.url, "phone");
		const reply = await post(first.url, "models", {}, token);
		assert.equal(reply.status, 200);
		assert.ok(
			reply.body.result.items.some(({ model }: { model: string }) =>
				model.startsWith("anthropic/"),
			),
		);
	} finally {
		first.child.kill("SIGTERM");
		await once(first.child, "exit");
	}

	await writeFile(
		path.join(env.HOME, ".tau", "config.json"),
		JSON.stringify({ excludeModels: ["anthropic/*"] }),
	);
	const second = await serve(env);
	try {
		const reply = await post(second.url, "models", {}, token);
		assert.equal(reply.status, 200);
		assert.ok(
			reply.body.result.items.every(
				({ model }: { model: string }) => !model.startsWith("anthropic/"),
			),
		);
	} finally {
		second.child.kill("SIGTERM");
		await once(second.child, "exit");
	}
});

test("a signal ends every stream with stopping and frees the home for the next start", async () => {
	const env = await home();
	const first = await serve(env);
	const token = await pair(env, first.url, "laptop");
	const frames: string[] = [];
	const ended = new Promise<void>((resolve) => {
		http
			.request(
				`${first.url}/v1/inbox`,
				{ method: "POST", headers: { Authorization: `Bearer ${token}` } },
				(response) => {
					response
						.setEncoding("utf8")
						.on("data", (chunk: string) => frames.push(chunk));
					response.on("end", () => resolve());
				},
			)
			.end("{}");
	});
	await new Promise((resolve) => setTimeout(resolve, 100));
	first.child.kill("SIGTERM");
	await ended;
	assert.match(frames.join(""), /data: \{"end":\{"reason":"stopping"\}\}/);
	const [code] = await once(first.child, "exit");
	assert.equal(code, 0);
	const second = await serve(env);
	try {
		assert.equal((await post(second.url, "projects", {}, token)).status, 200);
	} finally {
		second.child.kill("SIGKILL");
		await once(second.child, "exit");
	}
});

test("the default listen configuration is loopback port 6283 without binding it", async () => {
	const command = await import("../../src/command/command.js");
	assert.ok("serverConfig" in command);
	const config = command.serverConfig as (args: string[]) => unknown;
	assert.deepEqual(config([]), { port: 6283, allowedHosts: [] });
	assert.deepEqual(config(["--port", "0", "--allow-host", "tau.example"]), {
		port: 0,
		allowedHosts: ["tau.example"],
	});
});

test("a device command with no server, or an unknown command, fails with a message", async () => {
	const env = await home();
	const reload = await run(env, ["extension", "reload"]);
	assert.equal(reload.code, 1);
	assert.match(reload.stderr, /no Tau server/i);
	const none = await run(env, ["device", "list"]);
	assert.equal(none.code, 1);
	assert.match(none.stderr, /no Tau server/i);
	for (const args of [
		["extension"],
		["extension", "reload", "demo"],
		["extension", "remove"],
		["serve"],
		["--allow-host"],
		["--port"],
		["--port", "-1"],
		["--port", "1.5"],
		["--port", "65536"],
		["device"],
		["device", "pair"],
		["device", "pair", "a", "b"],
	]) {
		const wrong = await run(env, args);
		assert.equal(wrong.code, 2, args.join(" "));
		assert.match(wrong.stderr, /usage: tau/);
	}
});
