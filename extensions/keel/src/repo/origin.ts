import { type Exec, type Git, oid, success } from "./git.ts";
import type { RepoInfo, Sha } from "./types.ts";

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

export async function origin(
	exec: Exec,
	repo: Pick<RepoInfo, "root" | "base" | "trunk" | "github">,
) {
	const run = (...args: string[]) =>
		exec(args, repo.root, {
			env: {
				...Object.fromEntries(
					Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")),
				),
				GIT_TERMINAL_PROMPT: "0",
				GH_PROMPT_DISABLED: "1",
			},
			timeoutMs: 30_000,
		});
	const url = await run("git", "remote", "get-url", "--all", "origin");
	const name = url.code === 2 ? null : github(success(url).trimEnd());
	if (
		!name ||
		github(
			success(
				await run("git", "remote", "get-url", "--push", "--all", "origin"),
			).trimEnd(),
		) !== name
	)
		return null;
	if (repo.github && name !== repo.github)
		throw Error("The GitHub origin changed during the build.");
	const ref = `refs/heads/${repo.trunk}`;
	const base = `refs/heads/${repo.base}`;
	async function listHeads() {
		const listing = success(
			await run("git", "ls-remote", "--refs", "origin", base, ref),
		);
		const refs = new Map(
			listing
				.trimEnd()
				.split("\n")
				.filter(Boolean)
				.map((line) => {
					const [sha, branch] = line.split("\t");
					return [branch, oid(sha!) as Sha];
				}),
		);
		return {
			baseHead: refs.get(base) ?? null,
			trunkHead: refs.get(ref) ?? null,
		};
	}
	async function heads() {
		const { baseHead, trunkHead } = await listHeads();
		if (!baseHead) throw Error(`Missing origin/${repo.base}.`);
		// Fetch the advertised objects without sharing FETCH_HEAD or moving local branches.
		success(
			await run(
				"git",
				"fetch",
				"--no-tags",
				"--no-write-fetch-head",
				"--recurse-submodules=no",
				"--refmap=",
				"origin",
				baseHead,
				...(trunkHead ? [trunkHead] : []),
			),
		);
		return { baseHead, trunkHead };
	}
	async function verifyHeads(expected: { baseHead: Sha; trunkHead: Sha }) {
		const { baseHead, trunkHead } = await listHeads().catch(
			(error: unknown) => {
				throw Error(
					`Could not read origin refs: ${error instanceof Error ? error.message : String(error)}`,
				);
			},
		);
		for (const [branch, actual, want] of [
			[repo.trunk, trunkHead, expected.trunkHead],
			[repo.base, baseHead, expected.baseHead],
		] as const) {
			if (!actual) throw Error(`Missing origin/${branch}.`);
			if (actual !== want)
				throw Error(
					`origin/${branch} moved (expected ${want}, found ${actual}).`,
				);
		}
	}
	return { github: name, run, heads, ref, verifyHeads };
}

export async function conflicts(g: Git, base: Sha, head: Sha) {
	const result = await g.run(
		"merge-tree",
		"--write-tree",
		"--name-only",
		"--no-messages",
		oid(base),
		oid(head),
	);
	if (result.code === 1)
		return result.stdout.trimEnd().split("\n").slice(1).join(", ");
	success(result);
	return null;
}
