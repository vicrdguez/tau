import {
	type ConversationId,
	defineEntry,
	defineTask,
	type SubmissionId,
	type Tx,
} from "@earendil-works/pi-durable";
import { emit } from "../store/index.js";
import { selectedWorkflow } from "./creation.js";
import { DELIVERY_KIND } from "./dispatch-names.js";
import type { ObservationHost } from "./observation-tool.js";

const Admitted = defineEntry<{
	text: string;
	at: number;
	conversation: ConversationId;
	submission: SubmissionId;
}>("tau.dispatch.admitted");
const Failed = defineEntry<{
	text: string;
	at: number;
	conversation: ConversationId;
}>("tau.dispatch.failed");
const workflowLost =
	"The selected workflow is no longer available. Restore it before submitting the brief in this conversation.";
const admissionFailed =
	"Could not admit the brief. Inspect this conversation before submitting it again.";

export const deliveryFailure = (message: string | undefined) =>
	message === workflowLost ? workflowLost : admissionFailed;

type DeliveryInput = { readonly prompt: string; readonly workflow?: string };
export type DeliveryReceipt = { readonly submission: SubmissionId };

const completed = (submission: SubmissionId) =>
	({
		status: "terminal",
		outcome: { status: "completed", result: { submission } },
	}) as const;

async function fault(
	tx: Tx,
	conversation: ConversationId,
	at: number,
	message: string,
) {
	await emit(tx, Failed, { text: message, at, conversation });
	return {
		status: "terminal",
		outcome: { status: "faulted", error: { message } },
	} as const;
}

/** Installed in every project registry, independent of the destination agent's tool selection. */
export function deliveryTask(host: ObservationHost, project: string) {
	return defineTask<DeliveryInput, { phase: "deliver" }, DeliveryReceipt>({
		name: DELIVERY_KIND,
		version: 1,
		initial: () => ({ phase: "deliver" }),
		phases: {
			async deliver({ input }, runtime, context) {
				const conversation = runtime.conversationId;
				const delivered = await host.structural.run(async () => {
					try {
						const handle = await runtime.conversation(conversation, context);
						if (handle === undefined) throw new Error(admissionFailed);
						await runtime.commit(async (tx) => {
							const requestId = `tau:deliver:${runtime.taskId}`;
							const previous = await tx.submissionByRequest(
								conversation,
								requestId,
							);
							if (previous !== undefined) return completed(previous.id);
							const open = host.projects.get(project);
							if (open === undefined) throw new Error(admissionFailed);
							if (
								input.workflow !== undefined &&
								"refused" in
									selectedWorkflow(
										host.projects.catalogue,
										open,
										input.workflow,
									)
							)
								return fault(tx, conversation, runtime.now(), workflowLost);
							const submission = await handle.admit(tx, {
								type: "input",
								content: input.prompt,
								requestId,
								onAbort: "keep",
							});
							await emit(tx, Admitted, {
								text: `Admitted the agent brief in ${project} #${conversation}.`,
								at: runtime.now(),
								conversation,
								submission,
							});
							return completed(submission);
						}, context);
					} catch (error) {
						if (runtime.signal.aborted) throw error;
						await runtime.commit(
							(tx) => fault(tx, conversation, runtime.now(), admissionFailed),
							context,
						);
					}
					return { result: undefined };
				});
				if ("refused" in delivered && !runtime.signal.aborted) {
					// A closed structural queue means shutdown, not a destination fault.
					await new Promise<void>((resolve) =>
						runtime.signal.addEventListener("abort", () => resolve(), {
							once: true,
						}),
					);
				}
			},
		},
		async abort(_, runtime, context) {
			await runtime.commit(
				(tx) =>
					fault(tx, runtime.conversationId, runtime.now(), admissionFailed),
				context,
			);
		},
	});
}
