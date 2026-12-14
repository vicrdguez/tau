import {
	BACKGROUND_CONTEXT as context,
	withCancel,
} from "@earendil-works/chord/context";
import { type Op, opAt } from "@earendil-works/chord/delta";
import type { JsonValue } from "@earendil-works/chord/json";
import { Watch, type WatchHandle } from "@earendil-works/chord/watch";
import { type OpenDecisions, watchOpen } from "../store/host.js";
import type { OpenProject, Projects } from "./projects.js";
import { readBudget } from "./read-budget.js";

const inboxes = new WeakMap<Projects, Inbox>();

/** A complete snapshot and then changes, sharing the store watches while clients need them. */
export function watchInbox(
	projects: Projects,
): Promise<WatchHandle<JsonValue>> {
	let inbox = inboxes.get(projects);
	if (inbox === undefined) {
		inbox = new Inbox(projects);
		inboxes.set(projects, inbox);
	}
	return inbox.subscribe();
}

// A project can fail between dispatch and SSE startup. In that case the pipe
// sees the failure through closed, even though no listener can start anymore.
class Subscriber extends Watch<JsonValue> {
	override start(listener: Parameters<Watch<JsonValue>["start"]>[0]): void {
		if (this.open) super.start(listener);
	}
}

type End = { kind: "stopped" } | { kind: "failed"; error: unknown };

class Inbox {
	readonly #projects: Projects;
	readonly #unjoin: () => void;
	readonly #watches = new Map<string, WatchHandle<OpenDecisions>>();
	readonly #cancelAttaches = new Set<() => void>();
	readonly #values = new Map<string, OpenDecisions>();
	readonly #clients = new Set<Subscriber>();
	#snapshot: Record<string, JsonValue> | undefined;
	#ended: End | undefined;
	#opening = 0;
	#joining = 0;
	#ready = Promise.resolve();
	#wake = () => {};

	constructor(projects: Projects) {
		this.#projects = projects;
		// Register and capture the existing directory in one turn. A project is
		// either in the sweep or arrives through onBind, never both or neither.
		this.#unjoin = projects.onBind((open) => {
			void this.#join(() => this.#attach(open));
		});
		void this.#join(async () => {
			const betweenProjects = readBudget();
			for (const open of projects.all()) {
				if (this.#ended !== undefined) break;
				await this.#attach(open);
				await betweenProjects();
			}
		});
	}

	async subscribe(): Promise<WatchHandle<JsonValue>> {
		this.#opening++;
		try {
			// Include binds that arrive during discovery or while another join is held.
			while (this.#ended === undefined && this.#joining > 0) await this.#ready;
			if (this.#ended?.kind === "failed") throw this.#ended.error;
			const watch = new Subscriber(
				this.#current(),
				() => {
					this.#clients.delete(watch);
					this.#stopIfIdle();
				},
				() => {},
			);
			this.#clients.add(watch);
			return watch;
		} finally {
			this.#opening--;
			this.#stopIfIdle();
		}
	}

	async #join(work: () => Promise<void>) {
		if (this.#joining++ === 0) {
			this.#ready = new Promise<void>((resolve) => {
				this.#wake = resolve;
			});
		}
		try {
			await work();
		} catch (error) {
			this.#end({ kind: "failed", error });
		} finally {
			if (--this.#joining === 0) this.#wake();
		}
	}

	async #attach({ name, store }: OpenProject) {
		const attachment = withCancel(context);
		this.#cancelAttaches.add(attachment.cancel);
		let watch: WatchHandle<OpenDecisions>;
		try {
			watch = await watchOpen(store, attachment.context);
		} finally {
			this.#cancelAttaches.delete(attachment.cancel);
		}
		if (this.#ended !== undefined) {
			await watch.stop();
			return;
		}
		this.#watches.set(name, watch);
		this.#publish(name, watch.value, [["s", [name], watch.value]]);
		// Follow immediately, even if some other project or client is still waiting.
		watch.start(async (call) => {
			if (call.kind === "failed") this.#end(call);
			else if (call.ops.length > 0)
				this.#publish(
					name,
					call.value,
					call.ops.map((op) => opAt([name], op)),
				);
		});
		void watch.closed.then((end) => {
			if (end.kind !== "stopped") this.#end({ kind: "failed", error: end });
		});
	}

	#current() {
		this.#snapshot ??= Object.fromEntries(this.#values);
		return this.#snapshot;
	}

	#publish(name: string, value: OpenDecisions, ops: Op[]) {
		this.#values.set(name, value);
		this.#snapshot = undefined;
		if (this.#clients.size === 0) return;
		const call = {
			kind: "value",
			value: this.#current(),
			ops,
			retired: false,
		} as const;
		for (const client of this.#clients) client.advance(call, context);
	}

	#stopIfIdle() {
		if (this.#opening === 0 && this.#clients.size === 0)
			this.#end({ kind: "stopped" });
	}

	#end(end: End) {
		if (this.#ended !== undefined) return;
		this.#ended = end;
		inboxes.delete(this.#projects);
		this.#unjoin();
		this.#wake();
		for (const cancel of this.#cancelAttaches) cancel();
		for (const watch of this.#watches.values()) void watch.stop();
		this.#watches.clear();
		for (const client of this.#clients) client.end(end);
	}
}
