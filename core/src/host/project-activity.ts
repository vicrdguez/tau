import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { type Op, RESERVED_SEGMENTS } from "@earendil-works/chord/delta";
import {
	NativeWatch,
	type WatchEnd,
	type WatchHandle,
} from "@earendil-works/chord/watch";
import type { CommitObservation } from "@earendil-works/pi-durable";
import type { OpenProject } from "./projects.js";

type Activity = { epoch: string; stamps: Record<string, string> };

function subscription(value: Activity, detach: () => void) {
	const pending = new Map<string, string>();
	let stopped = false;
	// Chord owns delivery and termination. Queue only a wakeup: the pending map
	// keeps one latest stamp per changed key even when a device stops draining.
	const wake = new NativeWatch(
		null,
		() => {
			stopped = true;
			pending.clear();
			detach();
		},
		() => {},
	);
	const handle: WatchHandle<Activity> = {
		get value() {
			return value;
		},
		closed: wake.closed,
		stop: () => wake.stop(),
		start(listener) {
			if (stopped) return;
			wake.start(async (call, c) => {
				if (call.kind === "failed") return listener(call, c);
				let ops: Op[] = [];
				const stamps = { ...value.stamps };
				let replaceStamps = false;
				for (const [name, stamp] of pending) {
					stamps[name] = stamp;
					if (RESERVED_SEGMENTS.has(name)) replaceStamps = true;
					else ops.push(["s", ["stamps", name], stamp]);
				}
				// Keep legal names such as "constructor" in the payload, not in paths.
				if (replaceStamps) ops = [["s", ["stamps"], stamps]];
				pending.clear();
				value = { epoch: value.epoch, stamps };
				await listener({ kind: "value", value, ops, retired: false }, c);
			});
		},
	};
	return {
		handle,
		end: (end: WatchEnd) => wake.end(end),
		advance(changes: ReadonlyMap<string, string>) {
			const idle = pending.size === 0;
			for (const [name, stamp] of changes) pending.set(name, stamp);
			if (idle) wake.advance(null, context);
		},
	};
}

/** One in-memory stamp directory for the lifetime of the bound stores, independent of devices. */
export class ProjectActivity {
	readonly #epoch = randomUUID();
	readonly #stamps = new Map<string, string>();
	readonly #observers = new Map<string, CommitObservation>();
	readonly #subscribers = new Set<ReturnType<typeof subscription>>();
	readonly #pending = new Map<string, string>();
	#revision = 0;
	#scheduled: ReturnType<typeof setImmediate> | undefined;
	#end: WatchEnd | undefined;

	track({ name, store }: OpenProject): void {
		if (this.#end !== undefined) return;
		this.invalidate(name);
		try {
			this.#observers.set(
				name,
				store.harness.observeCommits({
					advance: ({ changes }) => {
						if (changes.length > 0) this.invalidate(name);
					},
					end: () => this.#fail(),
				}),
			);
		} catch {
			this.#fail();
		}
	}

	invalidate(name: string): void {
		if (this.#end !== undefined) return;
		const stamp = String(++this.#revision);
		this.#stamps.set(name, stamp);
		if (this.#subscribers.size === 0) return;
		this.#pending.set(name, stamp);
		this.#schedule();
	}

	invalidateAll(): void {
		for (const name of this.#stamps.keys()) this.invalidate(name);
	}

	watch(): WatchHandle<Activity> {
		if (this.#end !== undefined)
			throw new Error("Project activity is unavailable until restart.");
		// Flush older changes to the existing devices, then take the snapshot and
		// join in the same turn. The new device gets only changes after its snapshot.
		this.#flush();
		const subscriber = subscription(
			{ epoch: this.#epoch, stamps: Object.fromEntries(this.#stamps) },
			() => this.#subscribers.delete(subscriber),
		);
		this.#subscribers.add(subscriber);
		return subscriber.handle;
	}

	close(): void {
		this.#end ??= { kind: "stopped" };
		this.#flush();
	}

	#fail(): void {
		// No snapshot in this epoch can certify coverage after an observer ends.
		if (this.#end !== undefined) return;
		this.#end = {
			kind: "failed",
			error: new Error("Project activity is unavailable until restart."),
		};
		this.#schedule();
	}

	#schedule(): void {
		this.#scheduled ??= setImmediate(() => this.#flush());
	}

	#flush(): void {
		clearImmediate(this.#scheduled);
		this.#scheduled = undefined;
		if (this.#end !== undefined) {
			for (const observer of this.#observers.values()) observer.detach();
			this.#observers.clear();
			for (const subscriber of this.#subscribers) subscriber.end(this.#end);
			this.#stamps.clear();
		} else if (this.#pending.size > 0) {
			for (const subscriber of this.#subscribers)
				subscriber.advance(this.#pending);
		}
		this.#pending.clear();
	}
}
