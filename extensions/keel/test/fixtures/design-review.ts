import assert from "node:assert/strict";
import { type Decision, type DecisionPublication, request } from "tau";
import type { Tx } from "tau/durable";
import { BasisEntry } from "../../src/work.ts";

export const reviewPair = ({ id, basis }: Decision) => ({
	decision: id,
	basis,
});

// Decision doesn't expose publication. An exact request on the open basis
// is a no-op only if the evidence matches. A mismatch fails and rolls back.
export async function expectReviewPublication(
	s: { commit: <T>(f: (tx: Tx) => Promise<T>) => Promise<T> },
	d: Extract<Decision, { status: "open" }> & { text: string },
	expected?: {
		body: string;
		number: number;
		previous: DecisionPublication["previous"];
	},
) {
	let publication: DecisionPublication | undefined;
	if (expected) {
		const end = d.text.length;
		const start = end - expected.body.length;
		assert.ok(d.text.slice(0, start).endsWith("\n\n"));
		assert.equal(d.text.slice(start, end), expected.body);
		publication = {
			document: `keel:design:${d.conversation}`,
			number: expected.number,
			body: { start, end },
			previous: expected.previous,
		};
	}
	const { answer } = await import("../../src/agent.ts");
	await s.commit(async (tx) => {
		const basis = await tx.entry(BasisEntry, d.basis);
		assert.ok(basis);
		const duplicate = await request(tx, {
			subject: d.subject,
			conversation: d.conversation,
			title: d.title,
			basis,
			choices: d.choices,
			then: answer,
			requestedAt: d.requestedAt,
			...(publication && { publication }),
		});
		assert.equal(
			duplicate.id,
			d.id,
			"publication must match the issued decision",
		);
	});
}
