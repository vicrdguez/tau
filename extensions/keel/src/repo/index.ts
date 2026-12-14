import { realpath } from "node:fs/promises";
import {
	branch,
	buildWork,
	type Exec,
	Git,
	key,
	moved,
	occupied,
	oid,
	report,
	success,
} from "./git.ts";
import { integrate, landingCommit } from "./integrate.ts";
import { origin } from "./origin.ts";
import { manifestCommit } from "./project-checks.ts";
import type {
	PublishResult,
	RepoInfo,
	RepoOp,
	RepoResult,
	Sha,
	Worker,
} from "./types.ts";
import {
	advance,
	advanceTrunk,
	creation,
	deleteBranch,
	dirt,
	inspect,
	landedSince,
	materialize,
	ownedBranch,
	pinCandidate,
	remove,
	workerSpec,
	zlist,
} from "./worktrees.ts";

export { checksPath, type Exec, layout, nodeExec } from "./git.ts";
export type * from "./types.ts";
export { candidateRef, deleteCandidate } from "./worktrees.ts";

function optionBranch(option: "base" | "trunk", value: string) {
	const invalid = `Invalid \`${option}\` option ${JSON.stringify(value)}`;
	if (option === "trunk" && value.toLowerCase() === "main")
		throw new TypeError(`${invalid}: trunk cannot be main.`);
	if (/^(?:HEAD$|(?:refs|keel)(?:\/|$))/i.test(value))
		throw new TypeError(
			`${invalid}: use a short branch name outside Keel's namespace.`,
		);
	try {
		return branch(value);
	} catch (cause) {
		throw new TypeError(`${invalid}: use a short branch name.`, { cause });
	}
}

function branchOptions(base: string, trunk: string) {
	if (base.toLowerCase() === trunk.toLowerCase())
		throw new TypeError(
			"The `base` and `trunk` options must name distinct branches.",
		);
	return {
		base: optionBranch("base", base),
		trunk: optionBranch("trunk", trunk),
	};
}

export async function readRepo(
	exec: Exec,
	cwd: string,
	{
		base = "main",
		trunk = "trunk",
		forBuild = false,
	}: {
		base?: string;
		trunk?: string;
		forBuild?: boolean;
	} = {},
): Promise<RepoInfo> {
	const names = branchOptions(base, trunk);
	const g = new Git(exec, cwd);
	const root = await realpath(
		(await g.output("rev-parse", "--show-toplevel")).replace(/\n$/, ""),
	);
	const commonDir = await realpath(
		(
			await g.output("rev-parse", "--path-format=absolute", "--git-common-dir")
		).replace(/\n$/, ""),
	);
	if (forBuild) {
		const remote = await origin(exec, { root, ...names });
		if (remote)
			return {
				root,
				commonDir,
				...names,
				github: remote.github,
				...(await remote.heads()),
			};
	}
	const baseHead = await g.head(names.base);
	if (baseHead === null)
		throw Error(
			`The \`base\` option names branch ${base}, which does not exist.`,
		);
	const trunkHead = await g.head(names.trunk);
	if (
		forBuild &&
		trunkHead !== null &&
		trunkHead !== baseHead &&
		!(await g.ancestor(baseHead, trunkHead))
	)
		throw Error(
			`The branch named by the \`trunk\` option (${trunk}) does not descend from the branch named by the \`base\` option (${base}).`,
		);
	return { root, commonDir, ...names, baseHead, trunkHead };
}

/** The caller serializes conflicting ref updates; see README.md. */
export function converge(
	exec: Exec,
	repo: RepoInfo,
	op: RepoOp,
): Promise<RepoResult> {
	return report(async (): Promise<RepoResult> => {
		branchOptions(repo.base, repo.trunk);
		key(op.key);
		const g = new Git(exec, repo.commonDir);
		switch (op.kind) {
			case "start_build": {
				buildWork(op.branch);
				const base = repo.trunkHead ?? repo.baseHead;
				if (await creation(g, op.branch, base, op.key))
					return { kind: "started", base };
				if (!repo.github) {
					const at = await g.head(repo.trunk);
					if (
						(at !== null && at !== base) ||
						(at === null && repo.trunkHead !== null)
					) {
						if (at && (await landedSince(g, repo.trunk, base, at)))
							return { kind: "moved", actual: at, keelMoved: true };
						moved(at);
					}
					if (repo.trunkHead === null && !(await creation(g, repo.trunk, base)))
						await advance(g, repo.trunk, null, base, op.key, true);
				}
				await advance(g, op.branch, null, base, op.key);
				return { kind: "started", base };
			}
			case "worktree":
				await materialize(g, repo, op);
				return {
					kind: "worktree",
					base: op.base,
				};
			case "checkout":
				await materialize(g, repo, op);
				return { kind: "checkout" };
			case "remove":
				return remove(g, repo, op);
			case "delete_branch":
				return deleteBranch(g, op);
			case "merge_item":
			case "take_trunk":
				return integrate(g, repo, op);
			case "publish_checks": {
				const target = await manifestCommit(
					g,
					repo.trunkHead ?? repo.baseHead,
					op.key,
					op.file,
				);
				if (repo.github) return { kind: "landed", sha: target };
				const at = await g.head(repo.trunk);
				const published = at === target;
				if (!published && at !== repo.trunkHead) moved(at);
				const reason = await advanceTrunk(
					g,
					repo.trunk,
					repo.trunkHead,
					target,
					op.key,
					published,
					repo.trunkHead === null
						? { branch: repo.base, at: repo.baseHead }
						: undefined,
				);
				return reason
					? { kind: "landing_blocked", reason }
					: { kind: "landed", sha: target };
			}
			case "prepare_landing": {
				const sha = await landingCommit(g, op.landing);
				if (sha !== op.landing.expectedTrunk) return { kind: "prepared", sha };
				if (!repo.github) {
					const at = await g.head(repo.trunk);
					if (at !== sha) moved(at);
				}
				return { kind: "unchanged", sha };
			}
			case "land": {
				const { expectedTrunk, target } = op;
				const at = repo.github ? expectedTrunk : await g.head(repo.trunk);
				const published = at === target && at !== expectedTrunk;
				if (!published) {
					if (at !== expectedTrunk) moved(at);
					if ((await landingCommit(g, op)) !== target)
						throw new TypeError("stored target does not match landing plan");
					if (target === expectedTrunk)
						return { kind: "unchanged", sha: target };
				}
				if (repo.github) {
					const [, work] = op.key.split(":");
					await pinCandidate(g, work ?? "", op.key, target);
					return { kind: "landed", sha: target };
				}
				const reason = await advanceTrunk(
					g,
					repo.trunk,
					expectedTrunk,
					target,
					op.key,
					published,
				);
				return reason
					? { kind: "landing_blocked", reason }
					: { kind: "landed", sha: target };
			}
		}
	});
}

/** Use the build history and any trusted trunk pin the worker actually took.
 * In a criss-cross history neither best base alone contains all inherited work. */
async function comparisonBase(
	g: Git,
	build: Sha,
	item: Sha,
	inheritedTrunk: Sha | null,
): Promise<Sha> {
	const bases = (await g.output("merge-base", "--all", build, item))
		.trimEnd()
		.split("\n")
		.sort()
		.map((b) => oid(b) as Sha);
	if (inheritedTrunk && (await g.ancestor(inheritedTrunk, item)))
		bases.push(inheritedTrunk);
	let base = bases[0]!;
	for (const other of bases.slice(1)) {
		if (other === base || (await g.ancestor(other, base))) continue;
		if (await g.ancestor(base, other)) {
			base = other;
			continue;
		}
		const merge = await g.run(
			"merge-tree",
			"--write-tree",
			"--name-only",
			"--no-messages",
			"-z",
			base,
			other,
		);
		// Even a conflicted comparison tree is only a diff aid, never merged.
		if (merge.code !== 1) success(merge);
		base = await g.commit(
			zlist(merge.stdout)[0]!,
			[base, other],
			"comparison",
			"Inherited inputs",
		);
	}
	return base;
}

export async function checkWorkerCheckout(
	exec: Exec,
	repo: RepoInfo,
	worker: Worker,
) {
	workerSpec(repo, worker);
	if (!(await inspect(new Git(exec, repo.commonDir), repo, worker)))
		throw Error(`Missing worker checkout: ${worker.path}`);
}

export function readPublishable(
	exec: Exec,
	repo: RepoInfo,
	worker: Worker,
	inheritedTrunk: Sha | null = null,
): Promise<PublishResult> {
	return report(async (): Promise<PublishResult> => {
		workerSpec(repo, worker);
		const g = new Git(exec, repo.commonDir);
		const owned = await inspect(g, repo, worker);
		if (!owned) occupied(worker.path);
		if (owned.head === null) moved(null);
		const files = await dirt(owned.wt);
		if (files.length) return { kind: "dirty", files };
		if (!(await g.ancestor(worker.base, owned.head)))
			return { kind: "not_descendant" };
		const build = await g.head(worker.from);
		if (build === null) moved(null);
		await ownedBranch(g, worker.from);
		const sha = owned.head;
		const base = await comparisonBase(g, build, sha, inheritedTrunk);
		const at = await g.head(worker.branch);
		if (at !== sha) moved(at);
		return { kind: "ok", sha, base };
	});
}
