import { defineExtension, type Extension, type Tx } from "tau/durable";
import { answer, message, ownerWatch, stop, watch } from "./agent.ts";
import { guidanceSection, playbookTool, principleTool } from "./guidance.ts";
import { options } from "./options.ts";
import { arena, arenaAttempt, challenge } from "./procedures/arena.ts";
import { buildTask } from "./procedures/build.ts";
import { close, followUp } from "./procedures/close.ts";
import { settings } from "./roles.ts";
import { tools } from "./tools.ts";
import { SeatDoc } from "./work.ts";

export { telemetry } from "./procedures/arena.ts";
export { options };
export const extension: Extension = defineExtension({
	name: "keel",
	tasks: [
		answer,
		message,
		ownerWatch,
		watch,
		stop,
		buildTask,
		close,
		followUp,
		arena,
		arenaAttempt,
		challenge,
	],
	tools: [...tools, principleTool, playbookTool],
	sections: [
		guidanceSection(
			async ({ read, conversationId }, ctx) =>
				(await read.snapshot(SeatDoc, conversationId, ctx))?.role ?? null,
		),
	],
});
export async function entry(tx: Tx) {
	return settings("designer", await options.read(tx), null, extension);
}
