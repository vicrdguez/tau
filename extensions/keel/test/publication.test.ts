import assert from "node:assert/strict";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { step } from "../src/machine.ts";
import { buildStatus } from "../src/messages.ts";
import { publishHandover } from "../src/procedures/publish.ts";
import { type Exec, nodeExec, readRepo, type Sha } from "../src/repo/index.ts";
import { WorkDoc } from "../src/work.ts";
import { git, tempRepo } from "./fixtures/repo.ts";

const https = "https://github.com/example/book.git";
const url = "https://github.com/example/book/pull/1";
async function setup(t: TestContext, origin = https) {
	const { root, base } = await tempRepo(t);
	const remote = join(root, ".git", "upstream.git");
	git(root, "init", "--bare", remote);
	git(root, "branch", "release");
	git(root, "switch", "-c", "trunk");
	git(root, "commit", "--allow-empty", "-m", "Accepted revision");
	const sha = git(root, "rev-parse", "HEAD") as Sha;
	git(root, "commit", "--allow-empty", "-m", "Later work");
	git(root, "remote", "add", "origin", origin);
	const repo = await readRepo(nodeExec, root, { base: "release" });
	const delivery = {
		outcome: "accepted",
		landed: { sha, from: base as Sha, changed: true },
		build: { repo },
	} as const;
	const head = `keel/accepted/${sha}`;
	const prs: {
		url: string;
		headRefName: string;
		headRefOid: string;
		baseRefName: string;
		isCrossRepository: boolean;
		state: string;
	}[] = [];
	const settings = { loseResponse: false, denyCreate: false };
	let creates = 0;
	const exec: Exec = async (argv, cwd, options) => {
		assert.ok(options.timeoutMs && options.timeoutMs <= 60000);
		if (argv[0] === "git") {
			const transport = argv.includes("push") || argv.includes("ls-remote");
			return nodeExec(argv, cwd, {
				...options,
				env: {
					...options.env,
					GIT_CONFIG_GLOBAL: "/dev/null",
					GIT_CONFIG_NOSYSTEM: "1",
					GIT_ALLOW_PROTOCOL: "file",
					...(transport && {
						GIT_CONFIG_COUNT: "1",
						GIT_CONFIG_KEY_0: `url.${remote}.insteadOf`,
						GIT_CONFIG_VALUE_0: origin,
					}),
				},
			});
		}
		assert.equal(argv[0], "gh");
		const value = (flag: string) => argv[argv.indexOf(flag) + 1];
		assert.equal(value("--repo"), "github.com/example/book");
		assert.equal(value("--head"), head);
		if (argv.includes("list")) {
			assert.equal(value("--state"), "all");
			return { code: 0, stdout: JSON.stringify(prs), stderr: "" };
		}
		assert.ok(argv.includes("create"));
		creates++;
		assert.equal(value("--base"), "release");
		if (settings.denyCreate)
			return { code: 1, stdout: "", stderr: "permission denied" };
		prs.push({
			url,
			headRefName: head,
			headRefOid: git(remote, "rev-parse", `refs/heads/${head}`),
			baseRefName: "release",
			isCrossRepository: false,
			state: "OPEN",
		});
		return settings.loseResponse
			? { code: 1, stdout: "", stderr: "connection lost" }
			: { code: 0, stdout: url, stderr: "" };
	};
	return {
		root,
		remote,
		base,
		delivery,
		head,
		sha,
		prs,
		settings,
		creates: () => creates,
		publish: () => publishHandover(exec, delivery, "Revise book"),
	};
}

test("publish the accepted SHA, not later trunk, and recover an interrupted PR creation", async (t) => {
	const f = await setup(t, "git@github.com:example/book.git");
	f.settings.loseResponse = true;
	assert.ok((await f.publish())?.includes(url));
	assert.equal(
		git(f.remote, "for-each-ref", "--format=%(refname) %(objectname)"),
		`refs/heads/${f.head} ${f.sha}`,
	);
	assert.notEqual(git(f.root, "rev-parse", "trunk"), f.sha);
	f.prs[0]!.state = "MERGED";
	git(f.remote, "update-ref", "-d", `refs/heads/${f.head}`);
	assert.ok((await f.publish())?.includes(url));
	assert.equal(f.creates(), 1);
	assert.equal(git(f.remote, "for-each-ref"), "");
});

test("an occupied remote branch is not fast-forwarded to the accepted commit", async (t) => {
	const f = await setup(t);
	git(f.root, "push", f.remote, `${f.base}:refs/heads/${f.head}`);
	assert.match((await f.publish())!, /conflict|already|points/i);
	assert.equal(git(f.remote, "rev-parse", `refs/heads/${f.head}`), f.base);
	assert.equal(f.creates(), 0);
});

test("a PR with a different base, head commit, or source repository cannot stand for the accepted PR", async (t) => {
	const f = await setup(t);
	for (const conflict of [
		{ baseRefName: "main" },
		{ headRefOid: f.base },
		{ isCrossRepository: true },
	]) {
		f.prs.splice(0, 1, {
			url,
			headRefName: f.head,
			headRefOid: f.sha,
			baseRefName: "release",
			isCrossRepository: false,
			state: "OPEN",
			...conflict,
		});
		assert.match((await f.publish())!, /conflict|mismatch|different/i);
	}
	assert.equal(f.creates(), 0);
});

test("a failed PR create preserves acceptance and cleanup, and the next run reuses the head", async (t) => {
	const f = await setup(t, "ssh://git@github.com/example/book.git");
	f.settings.denyCreate = true;
	const publication = await f.publish();
	assert.ok(publication?.includes("permission denied"));
	const w = WorkDoc.definition.initial();
	w.delivery = { ...f.delivery, at: "closed", build: null, cas: null };
	const result = step(
		w,
		{ kind: "cleaned", kept: ["retained-worktree"], publication: publication! },
		{ now: 0, stamp: null, running: null },
	);
	assert.ok("actions" in result);
	const emit = result.actions.find((a) => a.do === "emit");
	assert.match(buildStatus(result.work, 1), /permission denied/);
	for (const fragment of ["accepted", "retained-worktree", "permission denied"])
		assert.ok(emit?.text.includes(fragment));
	f.settings.denyCreate = false;
	assert.ok((await f.publish())?.includes(url));
	assert.equal(f.prs.length, 1);
});

test("only a github.com origin with a matching push destination can publish", async (t) => {
	const f = await setup(t);
	git(f.root, "remote", "add", "other", https);
	git(f.root, "config", "remote.origin.pushurl", f.remote);
	assert.match((await f.publish())!, /skip|destination/i);
	git(
		f.root,
		"remote",
		"set-url",
		"origin",
		"https://github.com.example.test/example/book.git",
	);
	assert.match((await f.publish())!, /skip/i);
	git(f.root, "remote", "remove", "origin");
	assert.match((await f.publish())!, /skip/i);
	assert.equal(f.creates(), 0);
	assert.equal(git(f.remote, "for-each-ref"), "");
});

test("nonaccepted and unchanged handovers perform no publication commands", async (t) => {
	const { delivery } = await setup(t);
	const never: Exec = () => assert.fail("unexpected command");
	for (const outcome of ["declined", "cancelled", "rejected"] as const) {
		assert.equal(
			await publishHandover(never, { ...delivery, outcome }, "Book"),
			undefined,
		);
	}
	assert.equal(
		await publishHandover(
			never,
			{ ...delivery, landed: { ...delivery.landed, changed: false } },
			"Book",
		),
		undefined,
	);
});
