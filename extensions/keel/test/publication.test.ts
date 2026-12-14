import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { step } from "../src/machine.ts";
import { buildStatus } from "../src/messages.ts";
import { publishHandover } from "../src/procedures/publish.ts";
import {
	converge,
	type Exec,
	layout,
	nodeExec,
	readRepo,
	type Sha,
} from "../src/repo/index.ts";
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
	git(root, "push", remote, "release", "trunk");
	await writeFile(join(root, "book"), "new\nsecond\n");
	git(root, "commit", "-am", "Accepted revision | title");
	const sha = git(root, "rev-parse", "HEAD") as Sha;
	git(root, "commit", "--allow-empty", "-m", "Later work");
	git(root, "remote", "add", "origin", origin);
	const repo = {
		...(await readRepo(nodeExec, root, { base: "release" })),
		github: "example/book",
	};
	const delivery = {
		outcome: "accepted",
		landed: { sha, from: base as Sha, changed: true },
		build: { repo },
	} as const;
	const head = "trunk";
	const prs: {
		url: string;
		headRefName: string;
		headRefOid: string;
		baseRefName: string;
		isCrossRepository: boolean;
		state: string;
	}[] = [];
	const settings = { loseResponse: false, denyCreate: false };
	const bodies: string[] = [];
	let creates = 0;
	const exec: Exec = async (argv, cwd, options) => {
		const transport = argv.some((arg) =>
			["fetch", "push", "ls-remote"].includes(arg),
		);
		if (transport || argv[0] === "gh")
			assert.ok(options.timeoutMs && options.timeoutMs <= 60000);
		if (argv[0] === "git") {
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
		if (argv.includes("edit")) {
			assert.ok(argv.includes(url));
			bodies.push(value("--body")!);
			return { code: 0, stdout: url, stderr: "" };
		}
		assert.equal(value("--head"), head);
		if (argv.includes("list")) {
			assert.equal(value("--state"), "open");
			return {
				code: 0,
				stdout: JSON.stringify(prs.filter((p) => p.state === "OPEN")),
				stderr: "",
			};
		}
		assert.ok(argv.includes("create"));
		bodies.push(value("--body")!);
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
		exec,
		bodies,
		creates: () => creates,
		publish: (landed = delivery.landed) =>
			publishHandover(exec, { ...delivery, landed }),
	};
}

test("hosted builds start at origin even when local trunk contains pending work", async (t) => {
	const f = await setup(t);
	const repo = await readRepo(f.exec, f.root, {
		base: "release",
		forBuild: true,
	});
	assert.equal(repo.trunkHead, f.base);
	const branch = layout.buildBranch("91");
	assert.equal(
		(
			await converge(f.exec, repo, {
				kind: "start_build",
				key: "start:91",
				branch,
			})
		).kind,
		"started",
	);
	assert.equal(git(f.root, "rev-parse", branch), f.base);
	assert.notEqual(git(f.root, "rev-parse", "trunk"), f.base);
	const setupChecks = await converge(f.exec, repo, {
		kind: "publish_checks",
		key: "setup:91",
		file: "[]",
	});
	assert.equal(setupChecks.kind, "landed");
	assert.equal(
		git(f.root, "rev-parse", "trunk"),
		f.delivery.build.repo.trunkHead,
	);
	assert.equal(git(f.remote, "rev-parse", "trunk"), f.base);
});

test("a hosted landing is reviewable without advancing either trunk until accepted", async (t) => {
	const f = await setup(t);
	git(f.root, "switch", "main");
	git(f.root, "branch", "-f", "trunk", f.base);
	const repo = await readRepo(f.exec, f.root, {
		base: "release",
		forBuild: true,
	});
	const landing = {
		key: "land:1",
		expectedTrunk: f.base as Sha,
		combined: f.sha,
		message: "Book changes",
	};
	const r = await converge(f.exec, repo, {
		kind: "prepare_landing",
		key: landing.key,
		landing,
	});
	assert.ok(r.kind === "prepared");
	assert.equal(
		(await converge(f.exec, repo, { ...landing, kind: "land", target: r.sha }))
			.kind,
		"landed",
	);
	assert.equal(git(f.root, "rev-parse", "trunk"), f.base);
	assert.equal(git(f.remote, "rev-parse", "trunk"), f.base);
	assert.ok(git(f.root, "for-each-ref", "--contains", r.sha));
	assert.ok(
		(await f.publish({ ...f.delivery.landed, sha: r.sha }))?.includes(url),
	);
	assert.equal(git(f.remote, "rev-parse", "trunk"), r.sha);
	assert.equal(git(f.root, "rev-parse", "trunk"), r.sha);
});

test("a new trunk starts at the remote base and never at a local pending revision", async (t) => {
	const f = await setup(t);
	git(f.remote, "update-ref", "-d", "refs/heads/trunk");
	const repo = await readRepo(f.exec, f.root, {
		base: "release",
		forBuild: true,
	});
	assert.equal(repo.trunkHead, null);
	assert.equal(repo.baseHead, f.base);
	assert.ok(
		(
			await publishHandover(f.exec, { ...f.delivery, build: { repo } })
		)?.includes(url),
	);
	assert.equal(git(f.remote, "rev-parse", "trunk"), f.sha);
});

test("acceptance rolls one promotion forward, recovers a lost response and starts fresh after promotion", async (t) => {
	const f = await setup(t, "git@github.com:example/book.git");
	f.settings.loseResponse = true;
	assert.ok((await f.publish())?.includes(url));
	assert.equal(git(f.remote, "rev-parse", "trunk"), f.sha);
	assert.equal(
		git(f.remote, "for-each-ref", "--format=%(refname)"),
		"refs/heads/release\nrefs/heads/trunk",
	);
	assert.equal(git(f.remote, "rev-parse", "release"), f.base);
	const later = git(f.root, "rev-parse", "trunk") as Sha;
	assert.notEqual(later, f.sha);
	const body = f.bodies.at(-1)!;
	assert.ok(body.includes("https://github.com/example/book/commit/" + f.sha));
	assert.match(body, /Accepted revision.*\+2.*-1/);
	assert.doesNotMatch(body, /Later work|original/);
	f.settings.loseResponse = false;
	f.prs[0]!.headRefOid = later;
	assert.ok(
		(await f.publish({ from: f.sha, sha: later, changed: true }))?.includes(
			url,
		),
	);
	assert.equal(f.creates(), 1);
	assert.match(f.bodies.at(-1)!, /Accepted revision[\s\S]*Later work/);
	assert.ok(f.bodies.at(-1)!.includes("/commit/" + later));
	assert.ok((await f.publish())?.includes(url));
	assert.equal(git(f.remote, "rev-parse", "trunk"), later);
	f.prs[0]!.state = "MERGED";
	git(f.root, "switch", "release");
	git(f.root, "merge", "--no-ff", "trunk", "-m", "Promote");
	git(f.root, "push", f.remote, "release");
	await f.publish();
	assert.equal(f.creates(), 1);
	git(f.root, "switch", "trunk");
	git(f.root, "commit", "--allow-empty", "-m", "Next cycle");
	const next = git(f.root, "rev-parse", "HEAD") as Sha;
	assert.ok(
		(await f.publish({ from: later, sha: next, changed: true }))?.includes(url),
	);
	assert.equal(f.creates(), 2);
	assert.match(f.bodies.at(-1)!, /Next cycle/);
	assert.doesNotMatch(f.bodies.at(-1)!, /Accepted revision|Later work/);
});

test("an unaccepted parent cannot hitch a ride on a later acceptance", async (t) => {
	const f = await setup(t);
	const later = git(f.root, "rev-parse", "trunk") as Sha;
	assert.equal(
		await f.publish({ from: f.sha, sha: later, changed: true }),
		null,
	);
	assert.equal(git(f.remote, "rev-parse", "trunk"), f.base);
	assert.equal(f.creates(), 0);
});

test("a competing acceptance or conflicting remote base stops publication before the push", async (t) => {
	for (const branch of ["trunk", "release"]) {
		const f = await setup(t);
		git(f.root, "switch", "-c", "competing", f.base);
		await writeFile(join(f.root, "book"), "other\n");
		git(f.root, "commit", "-am", "Upstream");
		const upstream = git(f.root, "rev-parse", "HEAD");
		git(f.root, "push", f.remote, "HEAD:refs/heads/" + branch);
		assert.equal(await f.publish(), null);
		assert.equal(
			git(f.remote, "rev-parse", "trunk"),
			branch === "trunk" ? upstream : f.base,
		);
		assert.equal(f.creates(), 0);
	}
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
	w.delivery = {
		...f.delivery,
		at: "closed",
		build: null,
		cas: null,
		publication: publication!,
	};
	const result = step(
		w,
		{ kind: "cleaned", kept: ["retained-worktree"] },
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
	await assert.rejects(f.publish(), /destination/i);
	git(
		f.root,
		"remote",
		"set-url",
		"origin",
		"https://github.com.example.test/example/book.git",
	);
	await assert.rejects(f.publish(), /destination/i);
	git(f.root, "remote", "remove", "origin");
	await assert.rejects(f.publish(), /destination/i);
	assert.equal(f.creates(), 0);
	assert.equal(git(f.remote, "rev-parse", "trunk"), f.base);
});

test("nonaccepted and unchanged handovers perform no publication commands", async (t) => {
	const { delivery } = await setup(t);
	const never: Exec = () => assert.fail("unexpected command");
	for (const outcome of ["declined", "cancelled", "rejected"] as const) {
		assert.equal(
			await publishHandover(never, { ...delivery, outcome }),
			undefined,
		);
	}
	assert.equal(
		await publishHandover(never, {
			...delivery,
			landed: { ...delivery.landed, changed: false },
		}),
		undefined,
	);
});
