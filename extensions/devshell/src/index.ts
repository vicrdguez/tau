import { options as defineOptions } from "tau";
import { defineExtension, type ToolExecutionApi } from "tau/durable";
import { obj, opt, str } from "tau/schema";
import { Environments, waitFor } from "./environments.ts";

export const options = defineOptions(
	"devshell",
	obj({
		shell: opt(
			str({
				pattern: "^[A-Za-z0-9_][A-Za-z0-9_-]*$",
				description: "Named dev shell; omit for the default shell",
			}),
		),
	}),
);

// Tau owns a registry per project. Its immutable snapshot is shared by the project's
// tool calls, and a replaced registry snapshot must not reuse old activation state.
const projects = new WeakMap<ToolExecutionApi["registry"], Environments>();

export const extension = defineExtension({
	name: "devshell",
	sections: [
		{
			key: "devshell",
			render: ({ agent }) =>
				agent.tools.some(({ name }) => name === "bash")
					? 'Run project commands directly with bash (also in codemode); the Nix devshell activates automatically. Use devshell: "host" to bypass it for diagnostics, or "reload" to refresh after changing imported shell inputs.'
					: undefined,
		},
	],
	wraps: [
		{
			kind: "tool",
			tool: "bash",
			wrap: (base) => ({
				...base,
				parameters: {
					...base.parameters,
					properties: {
						...(base.parameters as { properties?: object }).properties,
						devshell: {
							type: "string",
							enum: ["host", "reload"],
							description:
								"Bypass (host) or refresh (reload) the project's Nix devshell",
						},
					},
				},
				execute(args, api, context) {
					const { devshell } = args as { devshell?: "host" | "reload" };
					const original = api.env;
					if (devshell === "host" || !original)
						return base.execute(args, api, context);
					// Let Bash validate its arguments and own all command execution and output semantics.
					const exec: typeof original.exec = async (
						command,
						opts,
						callContext,
					) => {
						const timeout = opts?.timeout;
						const deadline =
							timeout === undefined
								? Infinity
								: performance.now() + timeout * 1000;
						const timer =
							timeout === undefined
								? undefined
								: AbortSignal.timeout(Math.ceil(timeout * 1000));
						const signal = AbortSignal.any(
							[callContext.abortSignal, timer].filter(
								(value) => value !== undefined,
							),
						);
						let environments = projects.get(api.registry);
						if (!environments) {
							environments = new Environments();
							projects.set(api.registry, environments);
						}
						const timedOut = () =>
							new Error(`Command timed out after ${timeout} seconds`);
						try {
							const { shell } = await waitFor(
								api.commit(options.read, callContext),
								signal,
							);
							const env = await environments.get(
								opts?.cwd ?? original.cwd,
								shell,
								devshell === "reload",
								signal,
							);
							signal.throwIfAborted();
							const left = (deadline - performance.now()) / 1000;
							if (left <= 0) throw timedOut();
							return original.exec(
								command,
								{
									...opts,
									...(timeout === undefined ? {} : { timeout: left }),
									env: { ...env, ...opts?.env },
									inheritEnv: false,
								},
								callContext,
							);
						} catch (error) {
							callContext.abortSignal?.throwIfAborted();
							if (timer?.aborted) throw timedOut();
							throw error;
						}
					};
					const env = Object.assign(
						Object.create(original) as typeof original,
						{ exec },
					);
					return base.execute(args, { ...api, env }, context);
				},
			}),
		},
	],
});
