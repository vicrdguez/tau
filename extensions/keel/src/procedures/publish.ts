import { oid } from "../repo/git.ts";
import type { Exec, RepoInfo } from "../repo/index.ts";
import type { Landed, Outcome } from "../work.ts";

function github(url: string) {
	const match =
		/^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com(?::22)?\/|git@github\.com:)([a-z0-9-]+)\/([a-z0-9._-]+?)\/?$/i.exec(
			url,
		);
	if (!match) return null;
	const repo = match[2]!.replace(/\.git$/i, "");
	return repo && repo !== "." && repo !== ".."
		? `${match[1]}/${repo}`.toLowerCase()
		: null;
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
	title: string,
): Promise<string | undefined> {
	if (outcome !== "accepted" || !landed?.changed || !build) return;
	const { root, base } = build.repo;
	const head = `keel/accepted/${landed.sha}`;
	const ref = `refs/heads/${head}`;
	const run = (...args: string[]) =>
		exec(args, root, {
			env: {
				...Object.fromEntries(
					Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")),
				),
				GIT_TERMINAL_PROMPT: "0",
				GH_PROMPT_DISABLED: "1",
			},
			timeoutMs: 30_000,
		});
	function output(result: Awaited<ReturnType<Exec>>, operation: string) {
		if (result.code !== 0)
			throw Error(
				`${operation}: ${result.stderr.trim() || `exit ${result.code}`}`,
			);
		return result.stdout.trimEnd();
	}
	try {
		const sha = oid(landed.sha);
		const origin = await run("git", "remote", "get-url", "--all", "origin");
		if (origin.code === 2) return "PR skipped. No origin remote.";
		const repo = github(output(origin, "Read origin"));
		if (!repo)
			return "PR skipped. Origin is not a single github.com repository.";
		const destination = output(
			await run("git", "remote", "get-url", "--push", "--all", "origin"),
			"Read origin push destination",
		);
		if (github(destination) !== repo)
			return "PR skipped. Origin pushes to a different destination.";
		const gh = (...args: string[]) =>
			run("gh", "pr", ...args, "--repo", `github.com/${repo}`);
		const remoteHead = async () => {
			const found = output(
				await run("git", "ls-remote", "--refs", "origin", ref),
				"Read accepted branch",
			);
			if (found && found !== `${sha}\t${ref}`)
				throw Error(`${head} already points to a different commit.`);
			return Boolean(found);
		};
		function prUrl(value: string) {
			const prefix = `https://github.com/${repo}/pull/`;
			if (
				!value.toLowerCase().startsWith(prefix) ||
				!/^\d+$/.test(value.slice(prefix.length))
			)
				throw Error("gh returned an unexpected pull request URL.");
			return value;
		}
		async function existing() {
			const prs = JSON.parse(
				output(
					await gh(
						"list",
						"--head",
						head,
						"--state",
						"all",
						"--limit",
						"2",
						"--json",
						"headRefName,headRefOid,baseRefName,isCrossRepository,url",
					),
					"Find accepted PR",
				),
			);
			if (!Array.isArray(prs))
				throw Error("gh returned an unexpected PR list.");
			if (!prs.length) return null;
			const [pr] = prs;
			if (
				prs.length !== 1 ||
				pr.isCrossRepository !== false ||
				pr.headRefName !== head ||
				pr.headRefOid !== sha ||
				pr.baseRefName !== base
			)
				throw Error(
					`Conflicting PR for ${head}; expected ${sha} into ${base}.`,
				);
			return prUrl(pr.url);
		}
		const present = await remoteHead();
		const prior = await existing();
		if (prior) return `PR: ${prior}`;
		if (!present) {
			// The empty lease means create only. Even a racing fast-forward is refused.
			const pushed = await run(
				"git",
				"-c",
				"remote.origin.mirror=false",
				"push",
				"--no-follow-tags",
				"--recurse-submodules=no",
				`--force-with-lease=${ref}:`,
				"origin",
				`${sha}:${ref}`,
			);
			if (pushed.code !== 0 && !(await remoteHead()))
				output(pushed, "Push accepted branch");
		}
		const created = await gh(
			"create",
			"--head",
			head,
			"--base",
			base,
			"--title",
			title || `Accepted work ${sha.slice(0, 12)}`,
			"--body",
			`## Why\n\n${title || "The owner accepted this change."}\n\n## Accepted revision\n\n${sha}\n\nThis branch points to the accepted commit. Later work on the integration branch is not part of this pull request.`,
		);
		if (created.code !== 0) {
			const recovered = await existing();
			if (recovered) return `PR: ${recovered}`;
		}
		return `PR: ${prUrl(output(created, "Create accepted PR"))}`;
	} catch (error) {
		return `PR publication failed for ${head} into ${base}. ${error instanceof Error ? error.message : String(error)}`;
	}
}
