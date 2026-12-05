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
	Harness,
	Observer,
} from "@earendil-works/pi-durable";
import { NameDoc } from "../store/host.js";

type NamedView = ConversationView & { name?: string };

export async function watchNamed(
	h: Harness,
	id: ConversationId,
	window?: ConversationWindow,
): Promise<WatchHandle<NamedView>> {
	let view: ConversationView | undefined;
	let name: string | undefined;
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
	const named = (view: ConversationView): NamedView =>
		name === undefined ? view : { ...view, name };
	const observer: Observer<{ text?: string }> = {
		end,
		advance(call, c) {
			if (call.kind === "failed") return end(call);
			if (name === call.value.text) return;
			name = call.value.text;
			if (view && watch)
				watch.advance(
					{
						kind: "value",
						value: named(view),
						ops: [name === undefined ? ["d", ["name"]] : ["s", ["name"], name]],
						retired: false,
					},
					c,
				);
		},
	};
	try {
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
		// An advance can arrive before its attachment promise resolves.
		name ??= slot.value.text;
		const raw = await h.observeConversation(
			id,
			{
				end,
				advance(call, c) {
					if (call.kind === "failed") return end(call);
					view = call.value;
					if (!watch) return;
					const value = named(view);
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
		watch = new Watch(named(view), release, () => {});
		if (ended) watch.end(ended);
		return watch;
	} catch (error) {
		release();
		throw error;
	}
}
