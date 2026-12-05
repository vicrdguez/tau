export type { ExtensionModule, ModelCatalog, Provider } from "../host/index.js";
export type { DecisionInput, RequestDraft } from "../store/decisions.js";
export { decision, request, withdraw } from "../store/decisions.js";
export { emit, eventLog } from "../store/events.js";
export { conversationName, setConversationName } from "../store/names.js";
export {
	readProjectSnapshot,
	saveProjectSnapshot,
	saveWorkspaceSnapshot,
	withAnnotationImages,
} from "../store/project-snapshots.js";
export type {
	Annotation,
	AttachmentRef,
	Decision,
	DecisionId,
	DeviceId,
	EventData,
} from "../store/types.js";
export {
	modelChoice,
	options,
	proposeConversationName,
	prose,
	type RoleSettings,
	role,
} from "./helpers.js";
