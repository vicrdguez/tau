import { addedChecks, checksPin, parseChecks } from "../checks.ts";
import type { Event, Procedure } from "../machine.ts";
import { converge, layout, nodeExec } from "../repo/index.ts";
import type { Job } from "./job.ts";

export async function projectChecks(
	j: Job,
	p: Extract<Procedure, { kind: "checks" }>,
): Promise<Event> {
	const {
		n,
		plan: { repo, file },
	} = p;
	const finish = (text: string): Event => ({
		kind: "checks_finished",
		n,
		text,
	});
	if (j.w.checksRun?.n !== n) return finish("This proof is no longer current.");
	const checks = parseChecks(file);
	if ("invalid" in checks) return finish(checks.invalid);
	const work = String(j.input.work);
	const { key } = j;
	const moved =
		"The pinned branch moved. Read the checks playbook and submit checks again if still missing.";
	const proof = await j.remember("checks-proof", async () => {
		const r = await converge(nodeExec, repo, {
			kind: "prove_checks",
			key,
			work,
			file,
			checks,
		});
		if (r.kind === "checked") return { target: r.sha };
		if (r.kind === "moved") return { failure: moved };
		if (r.kind === "checks_failed") {
			const last = r.checks.at(-1);
			return {
				failure: [
					last
						? `Project check ${last.id} failed proof (exit ${last.code}).`
						: "Project checks could not be proven.",
					last?.tail,
					r.changes &&
						`The proof changed its checkout: ${JSON.stringify(r.changes)}.`,
					"Fix the checks and submit them again, or explain what is already failing in the project.",
				]
					.filter(Boolean)
					.join("\n\n"),
			};
		}
		return { failure: `Could not prove project checks: ${JSON.stringify(r)}` };
	});
	await j.remove(repo, {
		kind: "checkout",
		key,
		path: layout.integration(repo, work, key),
	});
	if (proof.target === undefined) return finish(proof.failure);
	const target = proof.target;
	// Claim publication only after the long proof. A superseded or closed work
	// cannot authorize this CAS. The same target can be resumed after a crash.
	await j.commit((tx) => j.event(tx, { kind: "authorize", by: p }));
	const result = await j.remember("checks-published", async () => {
		const r = await converge(nodeExec, repo, {
			kind: "publish_checks",
			key,
			target,
		});
		if (r.kind === "landed") return { passed: true };
		return {
			failure:
				r.kind === "moved"
					? moved
					: r.kind === "landing_blocked"
						? r.reason
						: JSON.stringify(r),
		};
	});
	if (!result.passed)
		return finish(`Could not add project checks. ${result.failure}`);
	const added = { ids: checks.map(({ id }) => id), at: checksPin(repo).at };
	return { kind: "checks_finished", n, added, text: addedChecks(added) };
}
