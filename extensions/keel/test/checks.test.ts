import assert from "node:assert/strict";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { parseChecks, readChecks } from "../src/checks.ts";
import { nodeExec, readRepo } from "../src/repo/index.ts";
import { tempRepo } from "./fixtures/repo.ts";
import { git, writeFiles } from "./repo/fixture.ts";

const manifest = ".keel/checks.json";
const check = { id: "test", argv: ["test", ""], timeoutMs: 1 };
const checks = [check, { id: "lint", argv: ["lint"], timeoutMs: 2147483647 }];
test("inputs are nonempty literal repository paths", () => {
	const parse = (inputs: unknown) =>
		parseChecks(JSON.stringify([{ ...check, inputs }]));
	const valid = ["Cargo.lock", "crates/", "dir with spaces/code.rs"];
	assert.deepEqual(parse(valid), [{ ...check, inputs: valid }]);
	for (const inputs of [
		[],
		null,
		"book",
		[1],
		...[
			"",
			" ",
			"/",
			"/tmp",
			"C:/dir",
			".",
			"..",
			"a/../b",
			"./src",
			"a//b",
			"a//",
			"dir\\file",
			"a\0b",
			"a\nb",
			"a*",
			"a?",
			"[ab]",
		].map((p) => [p]),
	])
		assert.ok("invalid" in parse(inputs), JSON.stringify(inputs));
});

async function committed(root: string) {
	git(root, "add", ".keel");
	git(root, "commit", "-m", "project policy");
	return (await readRepo(nodeExec, root)).baseHead;
}

test("checks come from the pinned commit, not a newer commit or the working copy", async (t) => {
	const { root } = await tempRepo(t);
	const repo = await readRepo(nodeExec, root);
	await writeFiles(root, { [manifest]: JSON.stringify(checks) });
	const at = await committed(root);
	await writeFile(join(root, manifest), "[]");
	await committed(root);
	await writeFile(join(root, manifest), "{}");
	assert.deepEqual(
		await readChecks(nodeExec, repo, { branch: repo.base, at }),
		checks,
	);
});

test("a missing manifest, symlink, or tree is not a regular checks blob", async (t) => {
	const { root } = await tempRepo(t);
	const repo = await readRepo(nodeExec, root);
	const path = join(root, manifest);
	const invalid = async (at: typeof repo.baseHead) => {
		const result = await readChecks(nodeExec, repo, { branch: repo.base, at });
		assert.ok("invalid" in result);
		assert.match(result.invalid, /\.keel\/checks\.json/);
	};
	await invalid(repo.baseHead);
	await writeFiles(root, { ".keel/target": JSON.stringify(checks) });
	await symlink("target", path);
	await invalid(await committed(root));
	await rm(path);
	await mkdir(path);
	await writeFile(join(path, "nested"), JSON.stringify(checks));
	await invalid(await committed(root));
});

test("a malformed manifest returns a setup error rather than a partial check list", async (t) => {
	const { root } = await tempRepo(t);
	const repo = await readRepo(nodeExec, root);
	for (const body of [
		"invalid JSON",
		"{}",
		"[]",
		"[null]",
		JSON.stringify([check, check]),
		...[
			{ id: "" },
			{ id: " " },
			{ id: 1 },
			{ argv: [] },
			{ argv: [""] },
			{ argv: "test" },
			{ argv: ["test", 1] },
			{ argv: ["test", "\0"] },
			...[0, 1.5, 2147483648, "1000", null].map((timeoutMs) => ({ timeoutMs })),
		].map((fields) =>
			JSON.stringify([check, { ...check, id: "second", ...fields }]),
		),
	]) {
		await writeFiles(root, { [manifest]: body });
		const result = await readChecks(nodeExec, repo, {
			branch: repo.base,
			at: await committed(root),
		});
		assert.ok("invalid" in result && result.invalid.length > 0, body);
	}
});
