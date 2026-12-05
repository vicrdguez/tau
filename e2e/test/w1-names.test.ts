import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { journey, until } from "./journey.ts";
import { call } from "./w1-steps.ts";

test("a slow proposal does not hold the designer busy or overwrite a phone rename", {
	timeout: 90_000,
}, async () => {
	const j = await journey();
	let release!: () => void;
	const held = new Promise<void>((r) => {
		release = r;
	});
	try {
		await j.ok("bind", { project: "p", workdir: j.root, extensions: ["w1"] });
		await j.ok("setOptions", {
			project: "p",
			extension: "w1",
			patch: { designer: "faux/a", implementer: "faux/a", reviewer: "faux/b" },
		});
		const { conversation } = await j.ok("create", {
			project: "p",
			workflow: "w1",
		});
		const target = { project: "p", conversation };
		let pending = false;
		j.faux.setResponses([
			call("publish_design", { text: "First design" }),
			async () => {
				pending = true;
				await held;
				return fauxAssistantMessage("Late suggestion");
			},
			call("publish_design", { text: "Second design" }),
		]);
		const live = await j.watch("open", target);
		await j.ok("input", { ...target, text: "First input", requestId: "first" });
		await until(
			"naming request in flight while designer idle",
			() => pending && !live.value.docs["pi.live"]?.run,
		);
		await j.ok("rename", { ...target, name: "Owner's name" }, j.phone);
		await j.ok("input", {
			...target,
			text: "Second input",
			requestId: "second",
		});
		await until("second design published", () =>
			live.value.entries.some(
				(e: { kind: string; data: { text?: string } }) =>
					e.kind === "w1.design" && e.data.text === "Second design",
			),
		);
		release();
		await until(
			"designer idle after second run",
			() => !live.value.docs["pi.live"]?.run,
		);
		assert.equal(live.value.name, "Owner's name");
		assert.equal(j.faux.state.callCount, 3);
		live.close();
	} finally {
		release();
		await j.close();
	}
});
