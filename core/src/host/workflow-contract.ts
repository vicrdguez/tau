import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type {
	ConversationId,
	Entry,
	EntryId,
	EntryRecord,
	Harness,
	JsonObject,
	Tx,
	TypedEntry,
} from "@earendil-works/pi-durable";
import {
	arr,
	compile,
	obj,
	opt,
	type Static,
	str,
} from "@earendil-works/pi-schema";
import type { DecisionId } from "../store/types.js";
import { PROJECT, ProjectDoc } from "./project-binding.js";

export const MAX_OBSERVATION_PAGE = 50;
export const recordKey = str({ minLength: 1, maxLength: 512 });
export const recordCursor = str({ minLength: 1, maxLength: 1024 });
const checkKey = compile(recordKey);
const checkName = compile(str({ pattern: PROJECT }));
export const checkViewDescription = compile(
	str({ minLength: 1, maxLength: 512 }),
);

export type WorkflowReference = {
	readonly project: string;
	readonly workflow: string;
	readonly key: string;
};

/** Use the binding of the tool caller's own store; the key is private to the workflow. */
export async function qualifyWorkflowReference(
	reader: Pick<Harness, "snapshot">,
	workflow: string,
	key: string,
	context: Context,
): Promise<WorkflowReference> {
	const project = (await reader.snapshot(ProjectDoc, context))?.project;
	if (typeof project !== "string" || !checkName.check(project))
		throw new Error("Workflow references require a bound project.");
	if (!checkName.check(workflow) || !checkKey.check(key))
		throw new Error("Invalid workflow name or record key.");
	return { project, workflow, key };
}

/** Committed reads in this workflow's project only. No transaction or conversation handle. */
export type WorkflowReader = Pick<Harness, "snapshot"> & {
	entry(id: EntryId, context: Context): Promise<EntryRecord | undefined>;
	entry<D extends JsonValue>(
		token: Entry<D>,
		id: EntryId,
		context: Context,
	): Promise<TypedEntry<D> | undefined>;
};

const row = obj({
	key: recordKey,
	summary: str({ maxLength: 2000 }),
	startKey: opt(recordKey),
});
export const checkRecordPage = compile(
	obj({
		items: arr(row, { maxItems: MAX_OBSERVATION_PAGE }),
		next: opt(recordCursor),
	}),
);
const detail = obj({ text: str(), startKey: opt(recordKey) });
export const checkRecordDetail = compile(detail);

export type WorkflowView = {
	readonly description: string;
	page(
		reader: WorkflowReader,
		query: { readonly limit: number; readonly cursor?: string },
		context: Context,
	): Promise<{
		readonly items: readonly Readonly<Static<typeof row>>[];
		readonly next?: string;
	}>;
	detail(
		reader: WorkflowReader,
		key: string,
		context: Context,
	): Promise<Readonly<Static<typeof detail>> | undefined>;
};

/** The host calls this before any creation writes, in the destination's creation commit. */
export type StartFromReference = (
	tx: Tx,
	input: { readonly reference: WorkflowReference; readonly prompt?: string },
	context: Context,
) => Promise<
	| { readonly kind: "refused"; readonly message: string }
	| {
			readonly kind: "ready";
			readonly prompt: string;
			readonly claim?: (
				tx: Tx,
				created: {
					readonly conversation: ConversationId;
					readonly cwd: string;
					readonly at: number;
				},
			) => void | Promise<void>;
	  }
>;

/** Application data on a workflow-delivered input, not on the decision answer itself. */
export type WorkflowInputData = JsonObject & {
	readonly tauReplyTo?: DecisionId;
};
