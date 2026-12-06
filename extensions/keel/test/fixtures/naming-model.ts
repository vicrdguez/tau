import {
	type FauxResponseStep,
	fauxAssistantMessage,
	type fauxProvider,
} from "tau/testing";

export type NamingResponse = Extract<
	FauxResponseStep,
	(...args: never[]) => unknown
>;

// Naming and generation share the model, but neither may consume the other's script.
export function namingScript(
	provider: ReturnType<typeof fauxProvider>,
	name: NamingResponse | undefined,
	...rounds: FauxResponseStep[]
) {
	const noName = fauxAssistantMessage("", {
		stopReason: "error",
		errorMessage: "No name scripted",
	});
	const respond: NamingResponse = (...args) => {
		const [request] = args;
		if (
			request.messages.some(
				(m) =>
					m.role === "system" &&
					typeof m.content === "string" &&
					m.content.startsWith("Name the work described"),
			)
		)
			return name ? name(...args) : noName;
		const round = rounds.shift() ?? noName;
		return typeof round === "function" ? round(...args) : round;
	};
	provider.setResponses(
		Array.from({ length: rounds.length + 3 }, () => respond),
	);
}
