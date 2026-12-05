import assert from "node:assert/strict";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { readChecks } from "../src/checks.ts";
import { nodeExec, readPublishable, readRepo } from "../src/repo/index.ts";
import { tempRepo } from "./fixtures/repo.ts";
import { fixture, git, writeFiles } from "./repo/fixture.ts";

const manifest = ".keel/checks.json";
const check = { id: "test", argv: ["test", ""], timeoutMs: 1 };
const checks = [check, { id: "lint", argv: ["lint"], timeoutMs: 2147483647 }];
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
	assert.deepEqual(await readChecks(nodeExec, repo, at), checks);
});

test("a missing manifest, symlink, or tree is not a regular checks blob", async (t) => {
	const { root } = await tempRepo(t);
	const repo = await readRepo(nodeExec, root);
	const path = join(root, manifest);
	const invalid = async (at: typeof repo.baseHead) => {
		const result = await readChecks(nodeExec, repo, at);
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
		const result = await readChecks(nodeExec, repo, await committed(root));
		assert.ok("invalid" in result && result.invalid.length > 0, body);
	}
});

test("worker publication includes a changed checks manifest alongside guidance", async (t) => {
	const f = await fixture(t);
	await f.startWorker();
	const guidance = ".keel/playbooks/verify.md";
	await writeFiles(f.worker.path, {
		[manifest]: "[]",
		[guidance]: "Verify",
		[manifest + ".bak"]: "backup",
	});
	git(f.worker.path, "add", ".keel");
	git(f.worker.path, "commit", "-m", "edit project checks and guidance");
	const current = await f.publish();
	assert.equal(current.kind, "ok");
	assert.deepEqual(current.changedPolicyFiles, [manifest, guidance]);
	const v1 = await readPublishable(
		nodeExec,
		f.repo,
		f.worker,
		null,
		"guidance",
	);
	assert.equal(v1.kind, "ok");
	assert.deepEqual(v1.changedPolicyFiles, [guidance]);
});
