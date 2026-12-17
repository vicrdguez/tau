import { type Exec, type Git, oid } from "../repo/git.ts";
import type { origin } from "../repo/origin.ts";
import type { RepoInfo, Sha } from "../repo/types.ts";

function output(result: Awaited<ReturnType<Exec>>, operation: string) {
	if (result.code !== 0)
		throw Error(
			`${operation}: ${result.stderr.trim() || `exit ${result.code}`}`,
		);
	return result.stdout.trimEnd();
}

async function changelog(g: Git, github: string, base: Sha, head: Sha) {
	const log = await g.output(
		"log",
		"--first-parent",
		"--reverse",
		"--diff-merges=first-parent",
		"--shortstat",
		"--no-color",
		"--no-decorate",
		"--no-notes",
		"--no-show-signature",
		"--no-ext-diff",
		"--no-textconv",
		"--encoding=UTF-8",
		"--format=%x00%H%x09%s",
		`${oid(base)}..${oid(head)}`,
		"--",
	);
	const rows = [
		"| Commit | Change | Added | Removed |",
		"| --- | --- | ---: | ---: |",
	];
	for (const entry of log.split("\0").slice(1)) {
		const [summary = "", ...stats] = entry.split("\n");
		const tab = summary.indexOf("\t");
		const sha = oid(summary.slice(0, tab));
		const text = summary
			.slice(tab + 1)
			.replace(/\s+/g, " ")
			.replace(/[\p{P}\p{S}]/gu, (c) => `&#${c.codePointAt(0)};`);
		const stat = stats.join(" ");
		const added = stat.match(/(\d+) insertions?\(\+\)/)?.[1] ?? "0";
		const removed = stat.match(/(\d+) deletions?\(-\)/)?.[1] ?? "0";
		rows.push(
			`| [${sha.slice(0, 12)}](https://github.com/${github}/commit/${sha}) | ${text} | +${added} | -${removed} |`,
		);
	}
	return rows.join("\n");
}

export async function promotion(
	g: Git,
	repo: RepoInfo,
	base: Sha,
	head: Sha,
	remote: NonNullable<Awaited<ReturnType<typeof origin>>>,
): Promise<string> {
	const { github } = remote;
	const gh = (...args: string[]) =>
		remote.run("gh", "pr", ...args, "--repo", `github.com/${github}`);
	async function write(...args: string[]) {
		await remote.verifyHeads({ baseHead: base, trunkHead: head });
		return gh(...args);
	}
	function prUrl(value: unknown) {
		const prefix = `https://github.com/${github}/pull/`;
		if (
			typeof value !== "string" ||
			!value.toLowerCase().startsWith(prefix) ||
			!/^\d+$/.test(value.slice(prefix.length))
		)
			throw Error("gh returned an unexpected pull request URL.");
		return value;
	}
	async function existing() {
		const prs: unknown = JSON.parse(
			output(
				await gh(
					"list",
					"--head",
					repo.trunk,
					"--base",
					repo.base,
					"--state",
					"open",
					"--limit",
					"2",
					"--json",
					"headRefName,baseRefName,isCrossRepository,url",
				),
				"Find promotion PR",
			),
		);
		if (!Array.isArray(prs)) throw Error("gh returned an unexpected PR list.");
		if (!prs.length) return null;
		if (prs.length !== 1)
			throw Error(`Multiple open PRs for ${repo.trunk} into ${repo.base}.`);
		const [pr] = prs;
		if (pr?.isCrossRepository !== false)
			throw Error(
				"Conflicting promotion PR: cross-repository or unknown source.",
			);
		if (pr.headRefName !== repo.trunk)
			throw Error(
				`Conflicting promotion PR: expected head branch ${repo.trunk}.`,
			);
		if (pr.baseRefName !== repo.base)
			throw Error(
				`Conflicting promotion PR: expected base branch ${repo.base}.`,
			);
		return prUrl(pr.url);
	}
	const body = `## Why\n\nPromote accepted, verified Keel handoffs.\n\n## Changes\n\n${await changelog(g, github, base, head)}`;
	async function update(pr: string) {
		output(await write("edit", pr, "--body", body), "Update promotion PR");
		return pr;
	}
	const prior = await existing();
	if (prior) return update(prior);
	const created = await write(
		"create",
		"--head",
		repo.trunk,
		"--base",
		repo.base,
		"--title",
		`Promote ${repo.trunk} into ${repo.base}`,
		"--body",
		body,
	);
	if (created.code !== 0) {
		const recovered = await existing();
		if (recovered) return update(recovered);
	}
	return prUrl(output(created, "Create promotion PR"));
}
