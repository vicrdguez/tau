declare const commitHash: unique symbol;
declare const branchName: unique symbol;
export type Sha = string & { readonly [commitHash]: true };
export type BranchName = string & { readonly [branchName]: true };

/** Snapshot at planning time. Persist this and the op before calling converge. */
export type RepoInfo = Readonly<{
	root: string;
	commonDir: string;
	base: BranchName;
	trunk: BranchName;
	baseHead: Sha;
	trunkHead: Sha | null;
	github?: string;
}>;

/** Designer-written, replay-safe commands stored in the Mandate, never merge-time tool arguments. */
export type Check = Readonly<{
	id: string;
	argv: readonly string[];
	inputs?: string[];
	timeoutMs: number;
}>;
export type CheckReport = Readonly<{
	id: string;
	code: number;
	tail: string;
	policy?: string;
	reusedFrom?: Sha;
}>;
export type ProofChanges = Readonly<{
	paths: readonly string[];
	headChanged: boolean;
}>;

export type Worker = Readonly<{
	kind: "worktree";
	key: string;
	path: string;
	branch: BranchName;
	from: BranchName;
	base: Sha;
}>;
export type Checkout = Readonly<{
	kind: "checkout";
	key: string;
	path: string;
	sha: Sha;
}>;
export type Landing = Readonly<{
	key: string;
	expectedTrunk: Sha;
	combined: Sha;
	message: string;
}>;
export type Integrate =
	| Readonly<{
			kind: "merge_item";
			hold?: true;
			pin?: Sha;
			previous?: { sha: Sha; reports: readonly CheckReport[] };
			key: string;
			integration: string;
			into: BranchName;
			expected: Sha;
			item: Sha;
			companions?: readonly Sha[];
			checks: readonly Check[];
			message: string;
	  }>
	| Readonly<{
			kind: "take_trunk";
			key: string;
			integration: string;
			build: BranchName;
			expected: Sha;
			trunk: Sha;
			checks: readonly Check[];
	  }>;
export type Remove = Readonly<{
	kind: "remove";
	key: string;
	target: Worker | (Omit<Checkout, "sha"> & { readonly sha?: Sha });
	merged?: boolean;
	mergedHead?: Sha;
	/** Close requires an exact tip, including before checkout release. */
	exactHead?: Sha;
}>;
export type DeleteBranch = Readonly<{
	kind: "delete_branch";
	key: string;
	branch: BranchName;
	base: Sha;
	expected: Sha;
}>;
export type RepoOp =
	| Readonly<{ kind: "start_build"; key: string; branch: BranchName }>
	| Worker
	| Checkout
	| Remove
	| DeleteBranch
	| Integrate
	| Readonly<{ kind: "prepare_landing"; key: string; landing: Landing }>
	| (Landing & Readonly<{ kind: "land"; target: Sha }>)
	| Readonly<{ kind: "publish_checks"; key: string; file: string }>;

export type Obstruction =
	| { kind: "occupied"; path: string; reason?: string }
	| { kind: "moved"; actual: Sha | null; keelMoved?: true };
export type RepoResult =
	| Obstruction
	| { kind: "started"; base: Sha }
	| { kind: "worktree"; base: Sha }
	| { kind: "checkout" }
	| { kind: "removed" }
	| { kind: "kept"; reason: string; files: readonly string[] }
	| { kind: "checked"; sha: Sha; checks: readonly CheckReport[] }
	| {
			kind: "merged";
			sha: Sha;
			checks: readonly CheckReport[];
	  }
	| {
			kind: "combined";
			sha: Sha;
			trunk: Sha;
			checks: readonly CheckReport[];
	  }
	| { kind: "conflict"; paths: readonly string[]; against: Sha }
	| {
			kind: "checks_failed";
			sha: Sha;
			checks: readonly CheckReport[];
			changes?: ProofChanges;
	  }
	| { kind: "prepared"; sha: Sha }
	| { kind: "unchanged"; sha: Sha }
	| { kind: "landed"; sha: Sha }
	| { kind: "landing_blocked"; reason: string };

export type PublishResult =
	| Obstruction
	| {
			kind: "ok";
			sha: Sha;
			base: Sha;
	  }
	| { kind: "dirty"; files: readonly string[] }
	| { kind: "not_descendant" };
