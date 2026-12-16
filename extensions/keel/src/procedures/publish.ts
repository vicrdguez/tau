import { type Exec, Git, oid, success } from "../repo/git.ts";
import { conflicts, origin } from "../repo/origin.ts";
import type { RepoInfo, Sha } from "../repo/types.ts";
import { advanceTrunk } from "../repo/worktrees.ts";
import type { Landed, Outcome, Publication } from "../work.ts";
import { promotion } from "./promotion.ts";

async function mirror(g: Git, repo: RepoInfo, head: Sha) {
	const old = await g.head(repo.trunk);
	if (old === head) return;
	if (old && !(await g.ancestor(old, head)))
		return `Local ${repo.trunk} has separate commits and was not updated.`;
	return advanceTrunk(g, repo.trunk, old, head, `accepted:${head}`, false);
}

export async function publishHandover(
	exec: Exec,
	{
		outcome,
		landed,
		build,
	}: {
		outcome: Outcome;
		landed: Landed | null;
		build: { repo: RepoInfo } | null;
	},
): Promise<Publication> {
	if (outcome !== "accepted")
		return { kind: "skipped", reason: "not_accepted" };
	if (!landed || !build) throw Error("Missing accepted landing.");
	if (!landed.changed) return { kind: "skipped", reason: "unchanged" };
	const { repo } = build;
	if (!repo.github) return { kind: "skipped", reason: "local" };
	const remote = await origin(exec, repo);
	if (!remote) throw Error("No matching GitHub destination.");
	const g = new Git(exec, repo.commonDir);
	const { sha, from } = landed;
	const { baseHead, trunkHead } = await remote.heads();
	let head = trunkHead;
	const replay = head && (await g.ancestor(sha, head));
	if (!head || !replay) {
		if (
			(head ?? baseHead) !== from ||
			(await conflicts(g, baseHead, sha)) !== null
		)
			return { kind: "skipped", reason: "upstream_moved" };
		if ((await g.output("show", "-s", "--format=%P", oid(sha))).trim() !== from)
			throw Error(
				"The accepted commit is not a single child of upstream trunk.",
			);
		const pushed = await remote.run(
			"git",
			"-c",
			"remote.origin.mirror=false",
			"push",
			"--no-follow-tags",
			"--recurse-submodules=no",
			`--force-with-lease=${remote.ref}:${head ?? ""}`,
			"origin",
			`${sha}:${remote.ref}`,
		);
		head = sha;
		if (pushed.code !== 0) {
			const current = (await remote.heads()).trunkHead;
			if (current === trunkHead) success(pushed);
			if (!current || !(await g.ancestor(sha, current)))
				return { kind: "skipped", reason: "upstream_moved" };
			head = current;
		}
	}
	const warning = await mirror(g, repo, head).catch(String);
	const published = `Published ${sha} to origin/${repo.trunk}.${warning ? ` ${warning}` : ""}`;
	try {
		if (await g.ancestor(head, baseHead))
			return {
				kind: "published",
				sha,
				promotion: { kind: "already_promoted" },
				text: `${published} Already promoted.`,
			};
		if (
			(replay || head !== sha) &&
			(await conflicts(g, baseHead, head)) !== null
		)
			throw Error(`origin/${repo.trunk} conflicts with origin/${repo.base}.`);
		const url = await promotion(
			g,
			remote.github,
			repo,
			baseHead,
			head,
			remote.run,
		);
		return {
			kind: "published",
			sha,
			promotion: { kind: "pr", url },
			text: `${published} PR: ${url}`,
		};
	} catch (error) {
		return {
			kind: "pr_failed",
			sha,
			text: `${published} PR publication failed. ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}
