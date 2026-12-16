import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import {
	branch,
	buildWork,
	Git,
	hasCode,
	hash,
	key,
	layout,
	moved,
	occupied,
	oid,
	part,
	success,
} from "./git.ts";
import type {
	BranchName,
	Checkout,
	DeleteBranch,
	Remove,
	RepoInfo,
	Sha,
	Worker,
} from "./types.ts";

export function zlist(value: string) {
	return value.split("\0").filter(Boolean);
}

async function entries(g: Git) {
	const data = await g.output("worktree", "list", "--porcelain", "-z");
	return data
		.split("\0\0")
		.filter(Boolean)
		.map((record) =>
			Object.fromEntries(
				zlist(record).map((line) => {
					const cut = line.indexOf(" ");
					return cut < 0
						? [line, ""]
						: [line.slice(0, cut), line.slice(cut + 1)];
				}),
			),
		);
}
async function stat(path: string) {
	try {
		return await lstat(path);
	} catch (e) {
		if (hasCode(e, "ENOENT")) return null;
		throw e;
	}
}

/** No path supplied by a stored effect can escape the layout. Never follow a
 * symlink in it, including a substituted directory at a formerly locked path. */
function pathWork(repo: RepoInfo, path: string) {
	const [work, name, ...more] = relative(
		join(repo.commonDir, "keel"),
		path,
	).split(sep);
	if (
		!work ||
		!name ||
		more.length ||
		path !== join(repo.commonDir, "keel", part(work), part(name, true))
	)
		occupied(path);
	return work;
}

export function workerSpec(repo: RepoInfo, w: Worker) {
	const work = buildWork(w.from);
	if (
		pathWork(repo, w.path) !== work ||
		!/^keel\/[^/]+\/item\/[a-zA-Z0-9][a-zA-Z0-9._-]*-[1-9][0-9]*$/.test(
			w.branch,
		) ||
		!w.branch.startsWith("keel/" + work + "/item/")
	)
		throw new TypeError("invalid worker target");
	branch(w.branch);
	oid(w.base);
}
function checksOut(
	ref: string,
	entry: Awaited<ReturnType<typeof entries>>[number],
) {
	return entry.branch?.toLowerCase() === ref.toLowerCase();
}

export async function freeBranch(
	g: Git,
	name: BranchName,
	integration?: string,
) {
	const ref = "refs/heads/" + name;
	const entry = (await entries(g)).find(
		(e) => e.worktree !== integration && checksOut(ref, e),
	);
	if (entry) occupied(entry.worktree!);
	const reserved = await branchReservation(g, name);
	if (reserved)
		occupied(
			ref,
			`Finish or abort the ${reserved.operation} in the checkout registered at ${reserved.admin}.`,
		);
}

async function branchReservation(g: Git, name: BranchName) {
	// During rebase and bisect, porcelain reports a detached HEAD even
	// though Git reserves the original branch. update-ref bypasses this
	// protection. Inspect the same per-worktree state before using it.
	const linked = join(g.cwd, "worktrees");
	const admins = [g.cwd];
	if (await stat(linked)) {
		for (const id of await readdir(linked)) admins.push(join(linked, id));
	}
	const ref = "refs/heads/" + name;
	for (const admin of admins) {
		for (const file of [
			"rebase-merge/head-name",
			"rebase-apply/head-name",
			"rebase-merge/update-refs",
			"BISECT_START",
		]) {
			try {
				const lines = (await readFile(join(admin, file), "utf8"))
					.toLowerCase()
					.split("\n");
				const bisect = file === "BISECT_START";
				if (lines.includes((bisect ? name : ref).toLowerCase()))
					return { admin, operation: bisect ? "bisect" : "rebase" };
			} catch (error) {
				if (!hasCode(error, "ENOENT")) throw error;
			}
		}
	}
}

function creationPrefix(name: BranchName) {
	return "keel create " + name + " ";
}

/** The checkouts and commits can outlive deletion/recreation of their
 * branches. Require Git's record for THIS name; a copied log isn't enough. */
export async function ownedBranch(
	g: Git,
	name: BranchName,
	effect?: string,
	base?: Sha,
) {
	const prefix = creationPrefix(name);
	const [sha, message] = (
		await g.output(
			"reflog",
			"show",
			"-1",
			"--fixed-strings",
			"--grep-reflog=" + prefix,
			"--format=%H%x00%gs",
			"refs/heads/" + name,
		)
	)
		.replace(/\n$/, "")
		.split("\0");
	if (
		!message ||
		(effect === undefined
			? !message.startsWith(prefix)
			: message !== prefix + effect) ||
		(base !== undefined && sha !== base)
	)
		occupied("refs/heads/" + name, "Cannot confirm branch creation ownership.");
}

/** A creation can be interrupted between ref creation and checkout. A reflog
 * entry distinguishes that case from an unrelated branch at the same base. */
export async function creation(
	g: Git,
	name: BranchName,
	target: Sha,
	effect?: string,
) {
	const ref = "refs/heads/" + name,
		at = await g.head(name);
	if (at !== null) {
		if (at !== target) moved(at);
		const log = await g.output("reflog", "show", "-1", "--format=%gs", ref);
		if (
			effect === undefined
				? !log.startsWith(creationPrefix(name))
				: log !== creationPrefix(name) + effect + "\n"
		)
			occupied(ref);
		return true;
	}
	const refs = (
		await g.output("for-each-ref", "--format=%(refname)", "refs/heads")
	).split("\n");
	if (
		refs.some((r) => r && (r.startsWith(ref + "/") || ref.startsWith(r + "/")))
	)
		occupied(ref);
	return false;
}

/** Only a continuous chain of keel landings from the snapshot explains a stale
 * start. A matching SHA after a manual reset/write is not that evidence. */
export async function landedSince(
	g: Git,
	name: BranchName,
	base: Sha,
	tip: Sha,
) {
	const log = await g.output(
		"reflog",
		"show",
		"--format=%H%x00%P%x00%gs",
		"refs/heads/" + name,
	);
	let next: string = tip;
	for (const line of log.trimEnd().split("\n")) {
		const [sha, parent, action] = line.split("\0");
		if (
			sha !== next ||
			!action?.startsWith(`keel advance ${name} `) ||
			!parent ||
			parent.includes(" ")
		)
			return false;
		if (parent === base) return true;
		next = parent;
	}
	return false;
}

export async function advance(
	g: Git,
	name: BranchName,
	old: Sha | null,
	to: Sha,
	effect: string,
	sharedCreation = false,
) {
	await freeBranch(g, name);
	await compareAndSwap(g, name, old, to, effect, sharedCreation);
}

type Source = { branch: BranchName; at: Sha };

async function compareAndSwap(
	g: Git,
	name: BranchName,
	old: Sha | null,
	to: Sha,
	effect: string,
	sharedCreation = false,
	source?: Source,
) {
	const ref = "refs/heads/" + branch(name);
	const expected = old === null ? "0".repeat(to.length) : oid(old);
	const r = await g.runWithInput(
		source &&
			`verify refs/heads/${branch(source.branch)} ${oid(source.at)}\nupdate ${ref} ${oid(to)} ${expected}\n`,
		"update-ref",
		"--no-deref",
		"--create-reflog",
		"-m",
		(old === null ? creationPrefix(name) : `keel advance ${name} `) +
			key(effect),
		...(source ? ["--stdin"] : [ref, oid(to), expected]),
	);
	if (r.code !== 0) {
		const actual = await g.head(name);
		if (actual === to) {
			if (old === null)
				await creation(g, name, to, sharedCreation ? undefined : effect);
			return;
		}
		if (actual !== old) moved(actual);
		if (source) {
			const at = await g.head(source.branch);
			if (at !== source.at) moved(at);
		}
		if (/cannot lock ref|exists; cannot create/.test(r.stderr)) occupied(ref);
		success(r);
	}
}

function parents(path: string) {
	const dirs = [];
	for (let dir = dirname(path); dir !== "."; dir = dirname(dir)) dirs.push(dir);
	return dirs;
}

async function untrackedCollision(wt: Git, old: Sha, to: Sha) {
	const added = zlist(
		await wt.output(
			"diff-tree",
			"--no-commit-id",
			"--no-renames",
			"--name-only",
			"--diff-filter=A",
			"-r",
			"-z",
			old,
			to,
		),
	);
	if (!added.length) return;
	const config = await wt.run("config", "--bool", "core.ignoreCase");
	const ignoreCase = config.code !== 1 && success(config).trimEnd() === "true";
	const normalize = (path: string) => (ignoreCase ? path.toLowerCase() : path);
	const incoming = new Set(added.map(normalize));
	const dirs = new Set([...incoming].flatMap(parents));
	// read-tree's dry run detects normal conflicts, but Git lets it overwrite
	// ignored files. Enumerate all untracked paths with no ignore rules.
	for (const file of zlist(await wt.output("ls-files", "--others", "-z"))) {
		const path = normalize(file.replace(/\/$/, ""));
		if (dirs.has(path) || [path, ...parents(path)].some((p) => incoming.has(p)))
			return file;
	}
}

async function different(wt: Git, ...args: string[]) {
	const r = await wt.run("diff", "--quiet", ...args, "--");
	if (r.code === 1) return true;
	success(r);
	return false;
}

export async function advanceTrunk(
	g: Git,
	name: BranchName,
	old: Sha | null,
	to: Sha,
	effect: string,
	published: boolean,
	source?: Source,
) {
	const ref = "refs/heads/" + name;
	const all = await entries(g);
	const attached = all.filter((entry) => checksOut(ref, entry));
	const operationIn = (operation: string, path: string) =>
		`Finish or abort the ${operation} in ${path}, then retry.`;
	if (!published) {
		const reserved = await branchReservation(g, name);
		if (reserved) {
			let path = all[0]?.worktree ?? g.cwd;
			if (reserved.admin !== g.cwd) {
				const link = await readFile(join(reserved.admin, "gitdir"), "utf8");
				path = dirname(resolve(reserved.admin, link.replace(/\n$/, "")));
			}
			return operationIn(reserved.operation, path);
		}
	}
	const entry = attached[0];
	if (!entry) {
		if (!published)
			await compareAndSwap(g, name, old, to, effect, false, source);
		return;
	}
	const path = entry.worktree!;
	if (
		old === null ||
		attached.length > 1 ||
		entry.branch !== ref ||
		"prunable" in entry
	)
		occupied(path);
	const wt = new Git(g.exec, path);
	const common = (
		await wt.output("rev-parse", "--path-format=absolute", "--git-common-dir")
	).replace(/\n$/, "");
	if (
		(await realpath(common)) !== g.cwd ||
		(await wt.output("symbolic-ref", "HEAD")).replace(/\n$/, "") !== ref
	)
		occupied(path);
	const staged = (at: Sha) =>
		different(wt, "--cached", "--ignore-submodules=none", oid(at));
	// The ref moves before the index. On replay the index, not HEAD, tells
	// us whether the two-tree update still needs to run.
	if (published && !(await staged(to))) return;
	const admin = (await wt.output("rev-parse", "--absolute-git-dir")).replace(
		/\n$/,
		"",
	);
	for (const [file, operation] of [
		["MERGE_HEAD", "merge"],
		["BISECT_START", "bisect"],
		["rebase-merge", "rebase"],
		["rebase-apply", "rebase"],
	] as const) {
		if (await stat(join(admin, file))) return operationIn(operation, path);
	}
	if (
		(await staged(old)) ||
		(await different(wt, "--ignore-submodules=untracked")) ||
		(await uncertainIndex(wt)).length
	)
		return `Commit or stash your changes in ${path}, then retry.`;
	const file = await untrackedCollision(wt, old, to);
	if (file)
		return `Move or delete ${JSON.stringify(file)} in ${path}, then retry.`;
	await wt.output("read-tree", "-n", "-m", "-u", oid(old), oid(to));
	if (!published) await compareAndSwap(g, name, old, to, effect);
	await wt.output("read-tree", "-m", "-u", old, to);
}

async function uncertainIndex(g: Git, removing = false) {
	// Git trusts assume-unchanged and skip-worktree bits. It also cannot
	// certify the absence of ignored/private files INSIDE a submodule.
	return zlist(await g.output("ls-files", "-v", "--stage", "-z"))
		.filter(
			(row) => /^[a-zS]/.test(row) || (removing && row.startsWith("H 160000 ")),
		)
		.map((row) => row.slice(row.indexOf("\t") + 1));
}

export async function dirt(
	g: Git,
	mode: "publish" | "remove" | "remove_merged" | "proof" = "publish",
) {
	const out = await g.output(
		"status",
		"--porcelain=v1",
		"-z",
		"--no-renames",
		mode === "proof" ? "--untracked-files=no" : "--untracked-files=all",
		mode === "proof"
			? "--ignore-submodules=untracked"
			: "--ignore-submodules=none",
		...(mode === "remove" ? ["--ignored"] : []),
	);
	const files = zlist(out).map((line) => line.slice(3));
	const uncertain = await uncertainIndex(
		g,
		mode === "remove" || mode === "remove_merged",
	);
	return [...new Set([...files, ...uncertain])];
}

function lockReason(target: Remove["target"]) {
	// A disposable checkout may attach to any branch. Never let its removal
	// policy apply to a worker, even if the caller mixes up their specs.
	return (
		(target.kind === "checkout" ? "keel checkout " : "keel ") + key(target.key)
	);
}

/** Registration + lock + both directions of Git's private gitdir link.
 * A stale registration alone proves nothing about the directory now there. */
async function registered(
	g: Git,
	repo: RepoInfo,
	target: Remove["target"],
	allowDamaged = false,
) {
	const { path } = target;
	const work = pathWork(repo, path);
	for (const p of [join(repo.commonDir, "keel"), dirname(path), path]) {
		const s = await stat(p);
		if (s && !s.isDirectory()) occupied(path);
	}
	const matches = (await entries(g)).filter((e) => e.worktree === path);
	if (matches.length > 1) occupied(path);
	const entry = matches[0];
	const present = await stat(path);
	if (!present && !entry) return null;
	if (!entry || entry.locked !== lockReason(target) || "prunable" in entry)
		occupied(path);
	const dot = join(path, ".git");
	const admins = join(repo.commonDir, "worktrees");
	async function pointsTo(admin: string, link: string, expected: string) {
		const file = join(admin, link);
		return (
			(await stat(file))?.isFile() &&
			resolve(admin, (await readFile(file, "utf8")).replace(/\n$/, "")) ===
				expected
		);
	}
	async function linksMatch(admin: string) {
		return (
			dirname(admin) === admins &&
			!admin.includes("\0") &&
			(await stat(admin))?.isDirectory() &&
			(await realpath(admin)) === admin &&
			(await pointsTo(admin, "commondir", repo.commonDir)) &&
			(await pointsTo(admin, "gitdir", dot))
		);
	}
	if ((await stat(dot))?.isFile()) {
		const pointer = /^gitdir: (.+)\n?$/.exec(await readFile(dot, "utf8"));
		if (pointer) {
			const admin = resolve(path, pointer[1]!);
			if (await linksMatch(admin))
				return { entry, admin, linked: true, present: true };
		}
	}
	// A missing forward link can prove only the *registration*, never a
	// directory at the old path. Only integration receipts/cleanup use this.
	if (
		allowDamaged &&
		target.kind === "checkout" &&
		path === layout.integration(repo, work, target.key)
	) {
		for (const id of await readdir(admins)) {
			const admin = join(admins, id);
			if (await linksMatch(admin))
				return { entry, admin, linked: false, present: !!present };
		}
	}
	occupied(path);
}

export async function inspect(
	g: Git,
	repo: RepoInfo,
	target: Worker | Checkout,
) {
	const owned = await registered(g, repo, target);
	if (!owned) return null;
	return inspectLinked(g, target, owned);
}

async function inspectLinked(
	g: Git,
	target: Worker | Checkout,
	{ entry, admin }: NonNullable<Awaited<ReturnType<typeof registered>>>,
) {
	const wt = new Git(g.exec, target.path);
	if (
		target.kind === "worktree" &&
		entry.branch !== "refs/heads/" + target.branch
	)
		occupied(target.path);
	const head = await wt.checkoutHead();
	if (head !== null && head !== entry.HEAD) moved(head);
	if (target.kind === "worktree") {
		if (head === null) moved(null);
		await ownedBranch(g, target.branch, target.key);
	}
	return { head, admin, wt, detached: "detached" in entry };
}

async function ensureWorktree(
	g: Git,
	repo: RepoInfo,
	target: Worker | Checkout,
	createIfMissing = true,
) {
	if (target.kind === "worktree") workerSpec(repo, target);
	else oid(target.sha);
	let owned = await inspect(g, repo, target);
	if (!owned && !createIfMissing) occupied(target.path);
	if (target.kind === "worktree") {
		if (!owned) {
			const from = await g.head(target.from);
			if (from !== target.base) moved(from);
		}
		const exists = await creation(g, target.branch, target.base, target.key);
		if (!exists) await advance(g, target.branch, null, target.base, target.key);
		if (!owned) await freeBranch(g, target.branch);
	}
	if (!owned) {
		const r = await g.run(
			"worktree",
			"add",
			"--lock",
			"--reason",
			lockReason(target),
			...(target.kind === "checkout" ? ["--detach"] : []),
			"--",
			target.path,
			target.kind === "checkout" ? target.sha : target.branch,
		);
		if (r.code !== 0) {
			if (
				(await stat(target.path)) ||
				/already (?:checked out|used by worktree|registered)/.test(r.stderr)
			)
				occupied(target.path);
			success(r);
		}
		owned = await inspect(g, repo, target);
		if (!owned) occupied(target.path);
	}
	return owned;
}

/** A damaged integration can supply receipts, but cannot host another command. */
export async function integrationCheckout(
	g: Git,
	repo: RepoInfo,
	target: Checkout,
	createIfMissing: boolean,
) {
	const registration = await registered(g, repo, target, true);
	if (registration)
		return {
			admin: registration.admin,
			owned: registration.linked
				? await inspectLinked(g, target, registration)
				: null,
		};
	if (!createIfMissing) occupied(target.path);
	const owned = await ensureWorktree(g, repo, target);
	return { admin: owned.admin, owned };
}

export async function materialize(
	g: Git,
	repo: RepoInfo,
	target: Worker | Checkout,
) {
	const owned = await ensureWorktree(g, repo, target);
	if (target.kind === "checkout" && !owned.detached) occupied(target.path);
	if (owned.head !== (target.kind === "checkout" ? target.sha : target.base))
		moved(owned.head);
	if ((await dirt(owned.wt)).length) occupied(target.path);
	return owned;
}

async function disposableBranch(
	g: Git,
	name: BranchName,
	effect: string,
	base: Sha,
	expected: Sha,
	checkout?: string,
) {
	const at = await g.head(name);
	if (at !== null) {
		if (at !== expected) moved(at);
		await ownedBranch(g, name, effect, base);
	}
	await freeBranch(g, name, checkout);
	return at;
}

async function deleteRef(g: Git, ref: string, expected: Sha) {
	const r = await g.run("update-ref", "--no-deref", "-d", ref, oid(expected));
	if (r.code !== 0) {
		const at = await g.directRef(ref);
		if (at === null) return;
		if (at !== expected) moved(at);
		success(r);
	}
}

export function candidateRef(work: string, effect: string) {
	if (
		!/^[1-9][0-9]*$/.test(work) ||
		!new RegExp(`^keel:${work}:[1-9][0-9]*$`).test(effect)
	)
		throw new TypeError("invalid candidate ownership key");
	return `refs/keel/candidates/${work}/${hash(effect)}`;
}

function pinMessage(ref: string, effect: string) {
	return `keel pin ${ref} ${effect}`;
}

async function pinned(g: Git, ref: string, effect: string) {
	const at = await g.directRef(ref);
	if (at === null) return null;
	const log = await g.output("reflog", "show", "--format=%H%x00%gs", ref);
	const [sha, message, ...rest] = log.split("\0");
	if (rest.length || message !== pinMessage(ref, effect) + "\n")
		occupied(
			ref,
			"Cannot confirm an unchanged candidate pin from its creation reflog.",
		);
	if (at !== sha) moved(at);
	return at;
}

export async function pinCandidate(
	g: Git,
	work: string,
	effect: string,
	target: Sha,
) {
	const ref = candidateRef(work, effect);
	const existing = await pinned(g, ref, effect);
	if (existing !== null) {
		if (existing !== target) moved(existing);
		return;
	}
	const r = await g.run(
		"update-ref",
		"--no-deref",
		"--create-reflog",
		"-m",
		pinMessage(ref, effect),
		ref,
		oid(target),
		"0".repeat(target.length),
	);
	if (r.code !== 0 && (await pinned(g, ref, effect)) !== target) success(r);
}

export async function deleteCandidate(g: Git, work: string, effect: string) {
	const ref = candidateRef(work, effect);
	const at = await pinned(g, ref, effect);
	if (at === null) return false;
	await deleteRef(g, ref, at);
	return true;
}

export async function deleteBranch(g: Git, op: DeleteBranch) {
	if (!/^keel\/[^/]+\/(?:build|item\/[^/]+)$/.test(op.branch))
		throw new TypeError("not a temporary Keel branch");
	const at = await disposableBranch(g, op.branch, op.key, op.base, op.expected);
	if (at) await deleteRef(g, "refs/heads/" + op.branch, at);
	return { kind: "removed" } as const;
}

export async function remove(
	g: Git,
	repo: RepoInfo,
	{ target, merged, mergedHead, exactHead }: Remove,
) {
	if (target.kind === "worktree") {
		workerSpec(repo, target);
		if (exactHead)
			await disposableBranch(
				g,
				target.branch,
				target.key,
				target.base,
				exactHead,
				target.path,
			);
		const owned = await inspect(g, repo, target);
		if (!owned) return { kind: "removed" } as const;
		if (exactHead && owned.head !== exactHead) moved(owned.head);
		if (
			merged === true &&
			mergedHead !== undefined &&
			!(await g.ancestor(owned.head!, mergedHead))
		)
			return {
				kind: "kept",
				reason: "worker HEAD is not included in mergedHead",
				files: [],
			} as const;
		const files = await dirt(
			owned.wt,
			merged === true ? "remove_merged" : "remove",
		);
		if (files.length)
			return {
				kind: "kept",
				reason: "worker has changes or files Git cannot certify are disposable",
				files,
			} as const;
		if (exactHead) {
			const at = await g.head(target.branch);
			if (at !== exactHead) moved(at);
		}
	} else {
		const registration = await registered(g, repo, target, true);
		if (!registration) return { kind: "removed" } as const;
		if (!registration.linked && registration.present) occupied(target.path);
	}
	// One force permits a dirty disposable verifier; two are required for
	// a locked registration. Do not unlock first (that loses the proof).
	await g.output("worktree", "remove", "--force", "--force", "--", target.path);
	return { kind: "removed" } as const;
}
