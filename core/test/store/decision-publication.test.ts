import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import type { DecisionPublication } from "tau";
import { request } from "tau";
import { Basis, context, setup } from "./setup.js";

const proof = {
	document: "release",
	number: 1,
	body: { start: 3, end: 9 },
	previous: null,
} satisfies DecisionPublication;
const text = "#\r\n🌳body\r\n";

async function fixture(t: TestContext) {
	const s = await setup();
	t.after(() => s.store.harness.close(context));
	const draft = await s.draft({ basis: await s.basis(text) });
	return { s, draft };
}

test("publication fields participate in open equality without entering Decision", async (t) => {
	const { s, draft } = await fixture(t);
	const legacy = await s.ask({ ...draft, subject: "legacy" });
	const other = await s.ask({ ...draft, subject: "other" });
	const first = await s.ask({ ...draft, publication: proof });
	assert.deepEqual(first, {
		...legacy,
		id: "test:k#1",
		subject: draft.subject,
	});
	const before = s.commits();
	const retry = {
		...proof,
		body: { end: 9, start: 3, extra: "ignored" },
		extra: "ignored",
	};
	assert.deepEqual(
		await s.ask({ ...draft, requestedAt: 2_000, publication: retry }),
		first,
	);
	assert.equal(s.commits(), before);
	let last = first;
	let number = 1;
	for (const change of [
		{ ...proof, document: "another" },
		{ ...proof, document: "another", number: 2 },
		{ ...proof, document: "another", number: 2, body: { start: 3, end: 11 } },
		{
			...proof,
			document: "another",
			number: 2,
			body: { start: 3, end: 11 },
			previous: { decision: legacy.id, basis: legacy.basis },
		},
		{
			...proof,
			document: "another",
			number: 2,
			body: { start: 3, end: 11 },
			previous: { decision: other.id, basis: other.basis },
		},
		undefined,
		proof,
	]) {
		const reissued = await s.ask({
			...draft,
			...(change && { publication: change }),
		});
		assert.equal(reissued.id, `test:k#${++number}`);
		assert.equal(reissued.basis, first.basis);
		assert.deepEqual(await s.read(last.id), { ...last, status: "superseded" });
		last = reissued;
	}
});

test("an invalid draft cannot mutate decisions even if the caller catches the error and commits", async (t) => {
	const { s, draft } = await fixture(t);
	const current = await s.ask({ ...draft, publication: proof });
	const before = s.commits();
	const { previous: _previous, ...missing } = proof;
	const invalid: Record<string, unknown> = {
		null: null,
		array: [],
		"missing previous": missing,
		"inherited previous": Object.assign(
			Object.create({ previous: null }),
			missing,
		),
		"undefined previous": { ...proof, previous: undefined },
		"string previous": { ...proof, previous: "legacy#1" },
		"missing previous basis": { ...proof, previous: { decision: current.id } },
		"missing previous decision": {
			...proof,
			previous: { basis: current.basis },
		},
		"missing document": { ...proof, document: undefined },
		"blank document": { ...proof, document: " \t\n" },
		"non-string document": { ...proof, document: 9 },
		"missing body": { ...proof, body: undefined },
		"array body": { ...proof, body: [3, 9] },
	};
	for (const number of [0, -1, 0.5, Infinity, NaN, 2 ** 53, "2"]) {
		invalid[`number ${typeof number} ${number}`] = { ...proof, number };
		invalid[`previous basis ${typeof number} ${number}`] = {
			...proof,
			previous: { decision: current.id, basis: number },
		};
	}
	for (const [start, end] of [
		[-1, 9],
		[3, 12],
		[3, 3],
		[9, 3],
		[3, 8.5],
		[3.5, 9],
		[4, 9],
		[3, 4],
		["3", 9],
	]) {
		invalid[`span ${typeof start} ${start}–${end}`] = {
			...proof,
			body: { start, end },
		};
	}
	for (const [label, publication] of Object.entries(invalid)) {
		await s.store.harness.commit(async (tx) => {
			await assert.rejects(
				request(tx, { ...draft, publication } as typeof draft),
				TypeError,
				label,
			);
		}, context);
	}
	for (const data of [
		undefined,
		{},
		null,
		{ text: 42 },
		{ text: "" },
		{ text: "#\r\n🌳body\ud800\r\n" },
		{ text: "#\r\n🌳body\udc00\r\n" },
	]) {
		const basis = { ...draft.basis, data } as typeof draft.basis;
		await assert.rejects(
			s.ask({ ...draft, basis, publication: proof }),
			TypeError,
		);
	}
	for (const id of [0, -1, 0.5, Infinity, 2 ** 53, "2"]) {
		const basis = { ...draft.basis, id } as typeof draft.basis;
		await assert.rejects(
			s.ask({ ...draft, basis, publication: proof }),
			TypeError,
		);
	}
	assert.equal(s.commits(), before);
	assert.deepEqual(await s.read(current.id), current);
	assert.deepEqual(await s.ask({ ...draft, publication: proof }), current);
	assert.equal((await s.ask(draft)).id, "test:k#2");
});

test("predecessors match the exact local document row, without table reads after an append", async (t) => {
	const { s, draft } = await fixture(t);
	const earlier = await s.ask({ ...draft, publication: proof });
	const legacy = await s.ask({ ...draft, subject: "legacy" });
	const previous = { decision: earlier.id, basis: earlier.basis };
	const next = { ...proof, number: 2, previous };
	const foreign = await setup();
	t.after(() => foreign.store.harness.close(context));
	const elsewhere = await foreign.ask({
		...(await foreign.draft()),
		subject: "foreign",
	});
	const invalid = [
		{ ...next, previous: { ...previous, basis: previous.basis + 1 } },
		{ ...next, previous: { decision: elsewhere.id, basis: elsewhere.basis } },
		{ ...next, previous: { ...previous, decision: "test:k#2" } },
		{ ...next, previous: { ...previous, decision: "test:k#01" } },
		{ ...next, previous: { ...previous, decision: "test:k#1\n" } },
		{ ...next, previous: { ...previous, decision: "test:k#9007199254740992" } },
		{ ...next, previous: { ...previous, decision: " " } },
		{ ...next, document: "different" },
		{ ...next, number: 1 },
	];
	const before = s.commits();
	for (const publication of invalid) {
		await assert.rejects(
			s.ask({ ...draft, publication } as typeof draft),
			TypeError,
		);
	}
	assert.equal(s.commits(), before);
	const appendAndRequest = (publication: DecisionPublication, stop?: Error) =>
		s.store.harness.commit(async (tx) => {
			const basis = await tx.appendEntry(Basis, s.conversation, {
				data: { text },
			});
			const opened = await request(tx, { ...draft, basis, publication });
			if (stop) throw stop;
			return opened;
		}, context);
	const stopped = new Error("caller rolled back");
	await assert.rejects(appendAndRequest(next, stopped), stopped);
	assert.equal(s.commits(), before);
	assert.deepEqual(await s.read(earlier.id), earlier);
	assert.equal(await s.read("test:k#2"), undefined);
	const second = await appendAndRequest(next);
	assert.equal(second.id, "test:k#2");
	assert.notEqual(second.basis, earlier.basis);
	const third = await appendAndRequest({
		...next,
		number: 3,
		previous: { decision: legacy.id, basis: legacy.basis },
	});
	assert.equal(third.id, "test:k#3");
});
