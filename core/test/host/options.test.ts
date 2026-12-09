import assert from "node:assert/strict";
import { test } from "node:test";
import { obj, str } from "@earendil-works/pi-schema";
import { options } from "tau";
import { modules } from "./extensions.js";
import { faux, start } from "./helpers.js";

test("extensions and models describe what the server has", async () => {
	const s = await start({ source: () => ({ modules, failures: [] }) });
	try {
		const listed = await s.call("extensions", {});
		assert.deepEqual(
			listed.body.result.items.map((e: { name: string; workflow: boolean }) => [
				e.name,
				e.workflow,
			]),
			[
				["flow", true],
				["notes", false],
				["search", false],
			],
		);
		assert.deepEqual(
			listed.body.result.items[2].schema,
			modules.search.options?.schema,
		);
		assert.ok(!("schema" in listed.body.result.items[1]));
		const models = await s.call("models", {});
		assert.deepEqual(
			models.body.result.items.map((m: { model: string }) => m.model),
			["faux/a", "faux/b", "faux/c"],
		);
		assert.equal(typeof models.body.result.items[0].name, "string");
	} finally {
		await s.close();
	}
});

test("setOptions merges a patch, stores set keys only, and refuses at JSON pointers without writing", async () => {
	const s = await start({ source: () => ({ modules, failures: [] }) });
	try {
		await s.call("bind", {
			project: "p",
			workdir: "/p",
			extensions: ["flow", "notes", "search"],
		});
		const set = (patch: object, extension = "flow") =>
			s.call("setOptions", { project: "p", extension, patch });
		const view = async () =>
			(await s.call("options", { project: "p" })).body.result.items;

		const before = await view();
		assert.deepEqual(
			before.map((i: { extension: string }) => i.extension),
			["flow", "search"],
		);
		assert.deepEqual(before[0].value, {});
		assert.ok(
			before[0].errors.some(
				(e: { path: string; keyword: string }) =>
					e.path === "/designer" || e.keyword === "required",
			),
		);

		assert.deepEqual((await set({ base: "trunk" })).body, {
			result: { value: { base: "trunk" } },
		});
		const badModel = await set({ designer: "faux/none" });
		assert.equal(badModel.status, 409);
		assert.equal(badModel.body.refused?.code, "bad_options");
		assert.ok(
			badModel.body.refused?.errors.some(
				(e: { path: string; keyword: string }) =>
					e.path === "/designer" && e.keyword === "format",
			),
		);
		const badKey = await set({ extra: 1 });
		assert.equal(badKey.body.refused?.code, "bad_options");
		assert.ok(
			badKey.body.refused?.errors.some(
				(e: { path: string }) => e.path === "/extra",
			),
		);
		assert.deepEqual((await view())[0].value, { base: "trunk" });

		assert.deepEqual((await set({ designer: "faux/a" })).body.result, {
			value: { base: "trunk", designer: "faux/a" },
		});
		assert.deepEqual((await set({ base: null })).body.result, {
			value: { designer: "faux/a" },
		});
		assert.deepEqual(
			(await set({ base: null })).body.result,
			{ value: { designer: "faux/a" } },
			"the same patch gives the same value",
		);
		const after = (await view())[0];
		assert.deepEqual(after.value, { designer: "faux/a" });
		assert.deepEqual(after.errors, []);

		const notes = await set({}, "notes");
		assert.equal(notes.status, 409);
		const absent = await s.call("setOptions", {
			project: "p",
			extension: "gone",
			patch: {},
		});
		assert.equal(absent.status, 409);
		assert.equal(absent.body.refused?.code, "extension_not_loaded");
		const project = await s.call("setOptions", {
			project: "nope",
			extension: "flow",
			patch: {},
		});
		assert.equal(project.body.refused?.code, "unknown_project");
	} finally {
		await s.close();
	}
});

test("whole-value field errors are the same on options reads and refused patches", async (t) => {
	const schema = obj({
		base: str({ default: "main" }),
		trunk: str({ default: "trunk" }),
		model: str(),
	});
	const unchecked = options("flow", schema);
	const checked = options("flow", schema, (value) =>
		value.base === value.trunk
			? [{ path: "/trunk", message: "Choose a trunk different from base." }]
			: [],
	);
	const source = (port: typeof unchecked) => () => ({
		modules: { flow: { ...modules.flow, options: port } },
		failures: [],
	});
	let s = await start({ source: source(unchecked) });
	t.after(() => s.close());
	await s.call("bind", { project: "p", workdir: "/p", extensions: ["flow"] });
	const set = (patch: object) =>
		s.call("setOptions", { project: "p", extension: "flow", patch });
	const view = async () => {
		const reply = await s.call("options", { project: "p" });
		assert.equal(reply.status, 200);
		return reply.body.result.items[0];
	};
	assert.equal((await set({ base: "main", trunk: "main" })).status, 200);
	s = await s.restart({ source: source(checked) });

	const before = await view();
	const error = {
		path: "/trunk",
		message: "Choose a trunk different from base.",
		keyword: "check",
	};
	assert.deepEqual(before.value, { base: "main", trunk: "main" });
	assert.ok(
		before.errors.some((e: { keyword: string }) => e.keyword === "required"),
	);
	assert.deepEqual(
		before.errors.filter((e: { keyword: string }) => e.keyword !== "required"),
		[error],
	);
	const refused = await set({ base: null });
	assert.equal(refused.status, 409);
	assert.equal(refused.body.refused?.code, "bad_options");
	assert.deepEqual(refused.body.refused?.errors, [error]);
	assert.deepEqual(await view(), before);
	assert.deepEqual((await set({ trunk: null })).body.result, {
		value: { base: "main" },
	});
});

// Failure cases: model options reject a known choice, accept a missing model, or
// accept an unrecognized suffix when its full model ID is not in the catalog.
test("model options validate the parsed model against the server catalog", async (t) => {
	const s = await start({
		source: () => ({ modules, failures: [] }),
		models: faux(["m", "x:bogus"]),
	});
	t.after(() => s.close());
	assert.equal(
		(
			await s.call("bind", {
				project: "p",
				workdir: "/p",
				extensions: ["flow"],
			})
		).status,
		200,
	);
	const set = (designer: string) =>
		s.call("setOptions", {
			project: "p",
			extension: "flow",
			patch: { designer },
		});
	for (const designer of ["faux/missing:high", "faux/m:bogus"]) {
		const reply = await set(designer);
		assert.equal(reply.body.refused?.code, "bad_options", designer);
		assert.ok(
			reply.body.refused?.errors.some(
				(e: { path: string; keyword: string }) =>
					e.path === "/designer" && e.keyword === "format",
			),
			designer,
		);
	}
	for (const designer of ["faux/x:bogus", "faux/m:high"]) {
		assert.deepEqual((await set(designer)).body, {
			result: { value: { designer } },
		});
	}
	const view = await s.call("options", { project: "p" });
	assert.deepEqual(view.body.result.items[0].errors, []);
});

test("a secret is replied as true and never as its value", async () => {
	const s = await start({ source: () => ({ modules, failures: [] }) });
	try {
		await s.call("bind", {
			project: "p",
			workdir: "/p",
			extensions: ["search"],
		});
		const key = "sk-secret-0123456789";
		const set = await s.call("setOptions", {
			project: "p",
			extension: "search",
			patch: { apiKey: key },
		});
		assert.deepEqual(set.body, { result: { value: { apiKey: true } } });
		const refused = await s.call("setOptions", {
			project: "p",
			extension: "search",
			patch: { provider: 3 },
		});
		assert.equal(refused.body.refused?.code, "bad_options");
		const options = await s.call("options", { project: "p" });
		assert.deepEqual(options.body.result.items[0].value, { apiKey: true });
		for (const reply of [set, refused, options]) {
			assert.ok(!JSON.stringify(reply.body).includes(key));
		}
		const restarted = await s.restart();
		try {
			const again = await restarted.call("options", { project: "p" });
			assert.deepEqual(again.body.result.items[0].value, { apiKey: true });
		} finally {
			await restarted.close();
		}
	} finally {
		await s.close().catch(() => {});
	}
});
