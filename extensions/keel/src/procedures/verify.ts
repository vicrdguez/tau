import { runAgent } from "../agent.ts";
import { boundByPath } from "../guidance.ts";
import { authority } from "../messages.ts";
import { Git } from "../repo/git.ts";
import { type CheckReport, layout, nodeExec, type Sha } from "../repo/index.ts";
import { type Build, bound, SeatDoc, TaskEntry } from "../work.ts";
import type { Job } from "./job.ts";

type Target = {
	scope: "full" | "landing" | "item";
	sha: Sha;
	base: Sha;
	reports: readonly CheckReport[];
	worker?: string;
};
export async function verifyCommit(j: Job, b: Build, t: Target) {
	const { work, procedure: by } = j.input,
		key = j.key + ":verify";
	const target = {
		kind: "checkout",
		key,
		path: layout.worktree(b.repo, String(work), "verify-" + j.runtime.taskId),
		sha: t.sha,
	} as const;
	const result = await j.remember("verdict", async () => {
		const document = bound(j.w.design)!.document;
		try {
			const facts = await j.remember("verifier-input", async () => {
				if (by.kind === "land")
					await j.commit((tx) =>
						j.event(tx, { kind: "landing", step: "take", run: by.run }),
					);
				const r = await j.apply(b.repo, target);
				if (r.kind !== "checkout") throw Error(JSON.stringify(r));
				const changed = (
					await new Git(nodeExec, b.repo.commonDir).output(
						"diff",
						"--no-ext-diff",
						"--no-textconv",
						"--no-renames",
						"--name-only",
						"-z",
						t.base,
						t.sha,
						"--",
					)
				)
					.split("\0")
					.filter(Boolean);
				const worker = t.worker && b.workers[t.worker];
				const text = await j.commit(async (tx) =>
					[
						`${t.scope} verification at ${t.sha}; diff base ${t.base}.`,
						await authority(tx, j.w),
						worker &&
							(
								await Promise.all(
									worker.tasks.map(
										async (id) => (await tx.entry(TaskEntry, id))!.data.text,
									),
								)
							).join("\n"),
						worker && worker.report,
						`Check receipts: ${JSON.stringify(t.reports)}`,
						`Changed .keel paths: ${JSON.stringify(changed.filter((p) => p.toLowerCase().startsWith(".keel/")))}`,
						...boundByPath(target.path, changed).map(
							(p) => p.name + "\n" + p.body,
						),
					]
						.filter(Boolean)
						.join("\n\n"),
				);
				return { text, document };
			});
			const to = await j.agent(
				"verifier",
				`verify ${t.worker ?? t.scope}`,
				target.path,
				{ by, document: facts.document },
			);
			const run = await runAgent(
				j.runtime,
				{ work, to, stamp: j.runtime.taskId, text: facts.text, key },
				j.ctx,
			);
			const verdict = (await j.runtime.snapshot(SeatDoc, to, j.ctx))?.verdict;
			if ("failure" in run || !verdict)
				throw Error("failure" in run ? run.failure : "no verdict");
			return { ...verdict, document: facts.document };
		} catch (error) {
			if (j.runtime.signal.aborted) throw error;
			return {
				outcome: "block" as const,
				text: `Inconclusive: ${error}`,
				document,
			};
		}
	});
	await j.remove(b.repo, target);
	return result;
}
