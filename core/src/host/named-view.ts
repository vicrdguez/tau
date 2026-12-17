import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
	Watch,
	type WatchEnd,
	type WatchHandle,
} from "@earendil-works/chord/watch";
import type {
	ConversationId,
	ConversationView,
	ConversationWindow,
	EntrySlot,
	Harness,
	Observer,
} from "@earendil-works/pi-durable";
import { NameDoc } from "../store/host.js";

type View = ConversationView | ConversationView<EntrySlot>;
type NamedView = View & { name?: string };

export async function watchNamed(
	h: Harness,
	id: ConversationId,
	{
		window,
		named,
		compact,
	}: {
		window: ConversationWindow | undefined;
		named: boolean;
		compact: boolean;
	},
): Promise<WatchHandle<NamedView>> {
	let view: View | undefined;
	let name: string | undefined;
	let nameObserved = false;
	let watch: Watch<NamedView> | undefined;
	let ended: WatchEnd | undefined;
	const detach: Array<() => void> = [];
	const release = () => {
		for (const stop of detach) stop();
	};
	const end = (reason: WatchEnd) => {
		ended = reason;
		watch?.end(reason);
	};
	const withName = (view: View): NamedView =>
		name === undefined ? view : { ...view, name };
	const observer: Observer<{ text?: string }> = {
		end,
		advance(call, c) {
			if (call.kind === "failed") return end(call);
			nameObserved = true;
			if (name === call.value.text) return;
			name = call.value.text;
			if (view && watch)
				watch.advance(
					{
						kind: "value",
						value: withName(view),
						ops: [name === undefined ? ["d", ["name"]] : ["s", ["name"], name]],
						retired: false,
					},
					c,
				);
		},
	};
	try {
		if (named) {
			let slot = await h.observeDoc(NameDoc, id, observer, context);
			if (!slot) {
				// An observer cannot follow the first write to an absent document.
				await h.commit(async (tx) => {
					await tx.doc(NameDoc, id);
				}, context);
				slot = await h.observeDoc(NameDoc, id, observer, context);
				if (!slot) throw Error("Conversation name document is missing");
			}
			detach.push(slot.detach);
			// Even a name deletion can arrive before the attachment resolves.
			if (!nameObserved) name = slot.value.text;
		}
		const observe = compact
			? h.observeCompactConversation.bind(h)
			: h.observeConversation.bind(h);
		const raw = await observe(
			id,
			{
				end,
				advance(call, c) {
					if (call.kind === "failed") return end(call);
					view = call.value;
					if (!watch) return;
					const value = withName(view);
					watch.advance(
						{
							...call,
							value,
							ops: call.ops.some((op) => op[0] === "r")
								? [["r", value as unknown as JsonValue]]
								: call.ops,
						},
						c,
					);
				},
			},
			context,
			window,
		);
		detach.push(raw.detach);
		view ??= raw.value;
		watch = new Watch(withName(view), release, () => {});
		if (ended) watch.end(ended);
		return watch;
	} catch (error) {
		release();
		throw error;
	}
}
