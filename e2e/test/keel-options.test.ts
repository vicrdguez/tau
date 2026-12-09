import assert from "node:assert/strict";
import { symlink } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { extensionSource } from "./extensions.ts";
import { journey } from "./journey.ts";

test("Keel saves same-provider roles and reports invalid combinations as option fields", async (t) => {
	const j = await journey();
	t.after(() => j.close());
	await symlink(extensionSource("keel"), join(j.home, "extensions", "keel"));
	await j.restart();
	await j.ok("bind", { project: "p", workdir: j.root, extensions: ["keel"] });
	const set = (patch: object) =>
		j.call("setOptions", { project: "p", extension: "keel", patch });
	const view = async () => (await j.ok("options", { project: "p" })).items[0];
	const models = {
		designer: "faux/a",
		coordinator: "faux/a",
		worker: "faux/a",
		verifier: "faux/b",
	};
	const initial = await view();
	const refused = await set(models);
	assert.equal(refused.status, 409, JSON.stringify(refused.body));
	assert.equal(refused.body.refused.code, "bad_options");
	assert.deepEqual(
		initial.errors.filter((e: { keyword: string }) => e.keyword !== "required"),
		refused.body.refused.errors,
	);
	assert.deepEqual(
		refused.body.refused.errors.map((e: { path: string }) => e.path),
		["/architecture_seat_2", "/architecture_judge"],
	);

	const valid = {
		...models,
		architecture_seat_1: "faux/a",
		architecture_seat_2: "faux/b",
		architecture_judge: "faux/a",
	};
	assert.deepEqual((await set(valid)).body, { result: { value: valid } });
	for (const [patch, path, message] of [
		[{ base: "TRUNK" }, "/trunk", /Base and trunk must differ/],
		[
			{ implementation_seat_1: "faux/b" },
			"/implementation_judge",
			/Configure implementation_judge/,
		],
	] as const) {
		const reply = await set(patch);
		assert.equal(reply.status, 409, JSON.stringify(reply.body));
		assert.equal(reply.body.refused.code, "bad_options");
		assert.equal(reply.body.refused.errors[0].path, path);
		assert.match(reply.body.refused.errors[0].message, message);
	}
	const saved = await view();
	assert.deepEqual(saved.value, valid);
	assert.deepEqual(saved.errors, []);
});
