import {
	defineExtension,
	type Extension,
	type JsonObject,
	type Tx,
} from "tau/durable";
import {
	answer,
	enqueueName,
	message,
	nameDesigner,
	nameDesignerHook,
	stop,
} from "./agent.ts";
import { guidanceSection, playbookTool, principleTool } from "./guidance.ts";
import { options } from "./options.ts";
import { arena, arenaAttempt, challenge } from "./procedures/arena.ts";
import { buildTask } from "./procedures/build.ts";
import { close, followUp } from "./procedures/close.ts";
import { settings } from "./roles.ts";
import { tools } from "./tools.ts";

export { options };
export const extension: Extension = defineExtension({
	name: "keel",
	tasks: [
		answer,
		message,
		enqueueName,
		nameDesigner,
		stop,
		buildTask,
		close,
		followUp,
		arena,
		arenaAttempt,
		challenge,
	],
	hooks: [
		nameDesignerHook,
		{
			task: "pi.tool",
			handlers: {
				beforeTool(call: { name: string; arguments: JsonObject }) {
					if (call.name === "bash" && call.arguments.timeout === undefined)
						return { arguments: { ...call.arguments, timeout: 300 } };
					return undefined;
				},
			},
		},
	],
	tools: [...tools, principleTool, playbookTool],
	sections: [guidanceSection],
});
export async function entry(tx: Tx) {
	return settings("designer", await options.read(tx), null, extension);
}
