import assert from "node:assert/strict";
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type { TaskId } from "tau/durable";
import { step } from "../src/machine.ts";
import { buildStatus } from "../src/messages.ts";
import { cleanClosedWork } from "../src/procedures/cleanup.ts";
import { publishHandover } from "../src/procedures/publish.ts";
import { Git, hash } from "../src/repo/git.ts";
import {
	converge,
	type Exec,
	layout,
	nodeExec,
	readRepo,
	type Sha,
} from "../src/repo/index.ts";
import { pinCandidate } from "../src/repo/worktrees.ts";
import type { Landed } from "../src/work.ts";
import { acceptedBuild, workId } from "./fixtures/cleanup.ts";
import { git, tempRepo } from "./fixtures/repo.ts";

const https = "https://github.com/example/book.git";
const url = "https://github.com/example/book/pull/1";
const pin = (work: number, task: number) =>
	`refs/keel/candidates/${work}/${hash(`keel:${work}:${task}`)}`;
const openPromotion = (head: string, sha: string) => ({
	url,
	headRefName: head,
	headRefOid: sha,
	baseRefName: "release",
	isCrossRepository: false,
	state: "OPEN",
});
function promoted(
	result: Awaited<ReturnType<typeof publishHandover>>,
	sha: Sha,
) {
	assert.ok(
		result.kind === "published",
		"text" in result ? result.text : undefined,
	);
	assert.equal(result.sha, sha);
	assert.deepEqual(result.promotion, { kind: "pr", url });
}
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
	const prs: ReturnType<typeof openPromotion>[] = [];
	const settings: {
		loseResponse: boolean;
		denyCreate: boolean;
		onList?: () => void | Promise<void>;
	} = { loseResponse: false, denyCreate: false };
	const bodies: string[] = [];
	const remoteCalls: string[] = [];
	let creates = 0;
	const exec: Exec = async (argv, cwd, options) => {
		const transport = argv.find((arg) =>
			["fetch", "push", "ls-remote"].includes(arg),
		);
		if (transport) remoteCalls.push(transport);
		if (argv[0] === "gh") remoteCalls.push(argv[2]!);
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
			assert.equal(value("--base"), "release");
			assert.equal(value("--limit"), "2");
			await settings.onList?.();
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
		prs.push(
			openPromotion(head, git(remote, "rev-parse", `refs/heads/${head}`)),
		);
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
		remoteCalls,
		creates: () => creates,
		publish: (landed: Landed = delivery.landed) =>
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
		key: "keel:91:1",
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
	promoted(await f.publish({ ...f.delivery.landed, sha: r.sha }), r.sha);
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
	promoted(
		await publishHandover(f.exec, { ...f.delivery, build: { repo } }),
		f.sha,
	);
	assert.equal(git(f.remote, "rev-parse", "trunk"), f.sha);
});

test("acceptance rolls one promotion forward despite a stale PR head OID and starts fresh after promotion", async (t) => {
	const f = await setup(t, "git@github.com:example/book.git");
	promoted(await f.publish(), f.sha);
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
	assert.equal(f.prs[0]!.headRefOid, f.sha);
	const rolled = await f.publish({ from: f.sha, sha: later, changed: true });
	assert.equal(git(f.remote, "rev-parse", "trunk"), later);
	promoted(rolled, later);
	assert.equal(f.bodies.length, 2);
	const cumulative = f.bodies.at(-1)!;
	assert.match(cumulative, /Accepted revision[\s\S]*Later work/);
	assert.ok(cumulative.includes("/commit/" + f.sha));
	assert.ok(cumulative.includes("/commit/" + later));
	promoted(await f.publish(), f.sha);
	assert.equal(git(f.remote, "rev-parse", "trunk"), later);
	assert.equal(f.creates(), 1);
	assert.equal(f.prs.length, 1);
	assert.equal(f.bodies.length, 3);
	assert.equal(f.bodies.at(-1), cumulative);
	f.prs[0]!.state = "MERGED";
	git(f.root, "switch", "release");
	git(f.root, "merge", "--no-ff", "trunk", "-m", "Promote");
	git(f.root, "push", f.remote, "release");
	const published = await f.publish();
	assert.ok(published.kind === "published");
	assert.equal(published.sha, f.sha);
	assert.deepEqual(published.promotion, { kind: "already_promoted" });
	assert.equal(f.creates(), 1);
	git(f.root, "switch", "trunk");
	git(f.root, "commit", "--allow-empty", "-m", "Next cycle");
	const next = git(f.root, "rev-parse", "HEAD") as Sha;
	promoted(await f.publish({ from: later, sha: next, changed: true }), next);
	assert.equal(f.creates(), 2);
	assert.match(f.bodies.at(-1)!, /Next cycle/);
	assert.doesNotMatch(f.bodies.at(-1)!, /Accepted revision|Later work/);
});

test("an unaccepted parent cannot hitch a ride on a later acceptance", async (t) => {
	const f = await setup(t);
	const later = git(f.root, "rev-parse", "trunk") as Sha;
	assert.deepEqual(
		await f.publish({ from: f.sha, sha: later, changed: true }),
		{ kind: "skipped", reason: "upstream_moved" },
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
		assert.deepEqual(await f.publish(), {
			kind: "skipped",
			reason: "upstream_moved",
		});
		assert.equal(
			git(f.remote, "rev-parse", "trunk"),
			branch === "trunk" ? upstream : f.base,
		);
		assert.equal(f.creates(), 0);
	}
});

test("a PR identity conflict is diagnosed without writing a PR or losing the pushed SHA", async (t) => {
	const f = await setup(t);
	const matching = openPromotion(f.head, f.sha);
	for (const [candidates, diagnostic] of [
		[[{ ...matching, isCrossRepository: true }], /cross.repository|fork/i],
		[[{ ...matching, headRefName: "other" }], /head branch/i],
		[[{ ...matching, baseRefName: "main" }], /base branch/i],
		[[matching, { ...matching, url: `${url}2` }], /multiple|ambiguous/i],
		[
			[{ ...matching, url: url.replace("/book/", "/other/") }],
			/unexpected.*URL/i,
		],
	] as const) {
		f.prs.splice(0, f.prs.length, ...candidates);
		const result = await f.publish();
		assert.ok(result.kind === "pr_failed");
		assert.equal(result.sha, f.sha);
		assert.match(result.text, diagnostic);
		assert.deepEqual(f.bodies, []);
		assert.equal(git(f.remote, "rev-parse", "trunk"), f.sha);
	}
});

for (const branch of ["trunk", "release"] as const) {
	for (const change of ["moves", "disappears"] as const) {
		const write = branch === "trunk" ? "edit" : "create";
		test(`origin/${branch} ${change} during PR lookup and prevents a stale ${write}`, async (t) => {
			const f = await setup(t);
			if (write === "edit") {
				// The PR metadata matches the selected SHA, not the live remote ref.
				f.prs.push(openPromotion(f.head, f.sha));
			}
			const ref = `refs/heads/${branch}`;
			const later = git(f.root, "rev-parse", "trunk");
			f.settings.onList = () => {
				assert.equal(git(f.remote, "rev-parse", "trunk"), f.sha);
				if (change === "moves")
					git(f.root, "push", f.remote, `${later}:${ref}`);
				else git(f.remote, "update-ref", "-d", ref);
			};
			const result = await f.publish();
			assert.equal(result.kind, "pr_failed");
			assert.equal(result.sha, f.sha);
			assert.match(result.text, new RegExp(`origin/${branch}`));
			assert.match(result.text, change === "moves" ? /moved/i : /missing/i);
			assert.deepEqual(f.bodies, []);
			assert.equal(
				git(f.remote, "for-each-ref", "--format=%(objectname)", ref),
				change === "moves" ? later : "",
			);
		});
	}
}

test("an unreadable remote at PR lookup leaves the accepted push but does not edit the PR", async (t) => {
	const f = await setup(t);
	f.prs.push(openPromotion(f.head, f.sha));
	const moved = `${f.remote}.unavailable`;
	f.settings.onList = () => rename(f.remote, moved);
	const result = await f.publish();
	assert.equal(result.kind, "pr_failed");
	assert.equal(result.sha, f.sha);
	assert.match(result.text, /read.*origin/i);
	assert.deepEqual(f.bodies, []);
	assert.equal(git(moved, "rev-parse", "trunk"), f.sha);
});

test("a lost create response is recovered by refreshing the PR body without another create", async (t) => {
	const f = await setup(t);
	f.settings.loseResponse = true;
	promoted(await f.publish(), f.sha);
	assert.equal(f.creates(), 1);
	assert.equal(f.prs.length, 1);
	assert.equal(f.bodies.length, 2);
	assert.equal(f.bodies[1], f.bodies[0]);
	assert.match(f.bodies[1]!, /Accepted revision.*\+2.*-1/);
	assert.ok(f.bodies[1]!.includes("/commit/" + f.sha));
	assert.deepEqual(f.remoteCalls.slice(f.remoteCalls.indexOf("list")), [
		"list",
		"ls-remote",
		"create",
		"list",
		"ls-remote",
		"edit",
	]);
});

test("trunk movement during lost-create recovery prevents a stale edit", async (t) => {
	const f = await setup(t);
	f.settings.loseResponse = true;
	const later = git(f.root, "rev-parse", "trunk");
	f.settings.onList = () => {
		if (f.prs.length)
			git(f.root, "push", f.remote, `${later}:refs/heads/trunk`);
	};
	const result = await f.publish();
	assert.equal(result.kind, "pr_failed");
	assert.equal(result.sha, f.sha);
	assert.match(result.text, /origin\/trunk.*moved/i);
	assert.equal(f.creates(), 1);
	assert.equal(f.prs.length, 1);
	assert.equal(f.bodies.length, 1);
	assert.equal(git(f.remote, "rev-parse", "trunk"), later);
});

test("a failed PR create retains recovery, records the push (even after cancellation), and replay reuses the head", async (t) => {
	const f = await setup(t, "ssh://git@github.com/example/book.git");
	const repo = await readRepo(f.exec, f.root, {
		base: "release",
		forBuild: true,
	});
	const build = await acceptedBuild(t, repo);
	f.settings.denyCreate = true;
	const publication = await f.publish(build.landed);
	assert.ok(publication.kind === "pr_failed");
	assert.equal(publication.sha, build.landed.sha);
	assert.equal(git(f.remote, "rev-parse", "trunk"), build.landed.sha);
	assert.match(publication.text, /permission denied/);
	const facts = { now: 0, stamp: null, running: null };
	const landing = {
		kind: "landed",
		run: 31,
		result: { kind: "landed", landed: build.landed, publication },
	} as const;
	for (const outcome of ["accepted", "cancelled"] as const) {
		const w = structuredClone(build.w);
		w.delivery =
			outcome === "accepted"
				? {
						at: "land",
						step: "cas",
						run: 31,
						verifier: null,
						build: build.build,
						accepted: build.landed,
					}
				: { ...build.closed, outcome, cas: 31, landed: null };
		const closed = step(w, landing, facts);
		assert.ok("actions" in closed && closed.work.delivery.at === "closed");
		assert.equal(closed.work.delivery.outcome, outcome);
		assert.deepEqual(closed.work.delivery.publication, publication);
		const cleanup = await cleanClosedWork(f.exec, workId, closed.work);
		assert.deepEqual(cleanup.removed, []);
		assert.ok(
			cleanup.kept.some((reason) => reason.includes(build.targets[0].path)),
		);
		const result = step(closed.work, { kind: "cleaned", ...cleanup }, facts);
		assert.ok("actions" in result);
		const emit = result.actions.find((a) => a.do === "emit");
		for (const output of [emit?.text ?? "", buildStatus(result.work, 1)]) {
			assert.ok(output.includes(outcome));
			assert.ok(output.includes(build.targets[0].path));
			assert.match(output, /permission denied/);
		}
	}
	assert.equal(git(f.root, "rev-parse", pin(workId, 11)), build.landed.sha);
	f.settings.denyCreate = false;
	promoted(await f.publish(build.landed), build.landed.sha);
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
		assert.deepEqual(await publishHandover(never, { ...delivery, outcome }), {
			kind: "skipped",
			reason: "not_accepted",
		});
	}
	assert.deepEqual(
		await publishHandover(never, {
			...delivery,
			landed: { ...delivery.landed, changed: false },
		}),
		{ kind: "skipped", reason: "unchanged" },
	);
});

test("published cleanup releases only proven pins of this work and preserves the rolling changelog", async (t) => {
	const f = await setup(t);
	const repo = await readRepo(f.exec, f.root, {
		base: "release",
		forBuild: true,
	});
	const build = await acceptedBuild(t, repo);
	const earlier = await build.land(12, "Superseded candidate");
	const moved = await build.land(13, "Moved pin");
	build.w.procedures.push(12 as TaskId, 13 as TaskId);
	const g = new Git(f.exec, repo.commonDir);
	const other = pin(43, 11);
	await pinCandidate(g, "43", "keel:43:11", build.landed.sha);
	await pinCandidate(g, "43", "keel:43:11", build.landed.sha);
	await assert.rejects(
		pinCandidate(g, "43", "keel:43:11", earlier.sha),
		/moved|occupied/i,
	);
	const legacy = `refs/keel/candidates/${build.landed.sha}`;
	git(f.root, "update-ref", legacy, build.landed.sha);
	git(f.root, "update-ref", pin(workId, 13), f.sha, moved.sha);
	const publication = await f.publish(build.landed);
	promoted(publication, build.landed.sha);
	const changelog = f.bodies.at(-1)!;
	assert.match(changelog, /Accept worker group/);
	assert.ok(changelog.includes("/commit/" + build.landed.sha));
	assert.doesNotMatch(changelog, /Superseded candidate|Moved pin/);
	for (const uncertain of [
		undefined,
		"Published " + build.landed.sha,
		{ ...publication, sha: f.sha },
	]) {
		build.w.delivery = {
			...build.closed,
			...(uncertain && { publication: uncertain }),
		};
		assert.deepEqual(
			(await cleanClosedWork(f.exec, workId, build.w)).removed,
			[],
		);
	}
	build.w.delivery = { ...build.closed, publication };
	const result = await cleanClosedWork(f.exec, workId, build.w);
	assert.match(result.kept.join("\n"), new RegExp(pin(workId, 13)));
	for (const task of [11, 12])
		assert.ok(result.removed.includes(pin(workId, task)));
	assert.equal(
		git(f.root, "for-each-ref", "--format=%(refname)", "refs/heads/keel"),
		"",
	);
	assert.equal(git(f.root, "rev-parse", other), build.landed.sha);
	assert.equal(git(f.root, "rev-parse", legacy), build.landed.sha);
	assert.equal(git(f.root, "rev-parse", pin(workId, 13)), f.sha);
	assert.equal(git(f.remote, "rev-parse", "trunk"), build.landed.sha);
	assert.equal(git(f.remote, "rev-parse", "release"), f.base);
	promoted(await f.publish(build.landed), build.landed.sha);
	assert.equal(f.creates(), 1);
	assert.equal(f.bodies.at(-1), changelog);
});

test("hosted no-op cleanup checks origin, not the local mirror, and never pushes or opens a PR", async (t) => {
	const f = await setup(t);
	const repo = await readRepo(f.exec, f.root, {
		base: "release",
		forBuild: true,
	});
	const build = await acceptedBuild(t, repo, true);
	assert.equal(build.landed.sha, f.base);
	const readOnly: Exec = (argv, cwd, options) => {
		assert.ok(!argv.includes("push") && argv[0] !== "gh");
		return f.exec(argv, cwd, options);
	};
	git(f.remote, "update-ref", "-d", "refs/heads/trunk");
	// Replace upstream history while local trunk still contains the old commit.
	git(f.root, "switch", "--orphan", "replacement");
	await writeFile(join(f.root, "book"), "replacement\n");
	git(f.root, "add", "book");
	git(f.root, "commit", "-m", "replacement");
	git(f.root, "push", "--force", f.remote, "HEAD:refs/heads/release");
	assert.deepEqual(
		(await cleanClosedWork(readOnly, workId, build.w)).removed,
		[],
	);
	git(f.root, "push", "--force", f.remote, f.base + ":refs/heads/release");
	const clean = await cleanClosedWork(readOnly, workId, build.w);
	assert.deepEqual(clean.kept, []);
	assert.equal(
		git(
			f.root,
			"for-each-ref",
			"--format=%(refname)",
			"refs/heads/keel",
			"refs/keel/candidates",
		),
		"",
	);
	assert.equal(
		git(f.remote, "for-each-ref", "--format=%(refname)"),
		"refs/heads/release",
	);
	assert.equal(f.creates(), 0);
});
