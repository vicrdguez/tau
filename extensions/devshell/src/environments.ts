import { createHash } from "node:crypto";
import { addAbortListener } from "node:events";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { activate } from "./activate.ts";

// Reload replaces the module while tool calls can still be running. Keep only the
// permit for a physical checkout process-wide: different projects/loads never share exports.
const permitsKey = Symbol.for("tau.devshell.activation-permits");
const host = globalThis as typeof globalThis & {
	[permitsKey]?: Map<string, Promise<void>>;
};

type Environment = Awaited<ReturnType<typeof activate>>;
type Flight = {
	readonly kind: "activating";
	readonly identity: string;
	readonly reload: boolean;
	readonly result: Promise<Environment>;
	readonly controller: AbortController;
	waiters: number;
};
type Ready = {
	readonly kind: "ready";
	readonly identity: string;
	readonly env: Environment;
};

function ifPresent<T>(promise: Promise<T>): Promise<T | undefined> {
	return promise.catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
		return undefined;
	});
}

async function fingerprint(root: string, shell: string | undefined) {
	const [directory, flake, lock] = await Promise.all([
		stat(root),
		readFile(join(root, "flake.nix")),
		ifPresent(readFile(join(root, "flake.lock"))),
	]);
	const hash = (bytes: Buffer) =>
		createHash("sha256").update(bytes).digest("hex");
	return JSON.stringify([
		directory.dev,
		directory.ino,
		shell,
		hash(flake),
		lock && hash(lock),
	]);
}

// End this call's wait without cancelling the work another caller may be waiting for.
export async function waitFor<T>(work: Promise<T>, signal: AbortSignal) {
	let listener: ReturnType<typeof addAbortListener> | undefined;
	const cancelled = new Promise<never>((_, reject) => {
		listener = addAbortListener(signal, () => reject(signal.reason));
	});
	try {
		return await Promise.race([work, cancelled]);
	} finally {
		listener?.[Symbol.dispose]();
	}
}

export class Environments {
	readonly #slots = new Map<string, Ready | Flight>();

	async get(
		cwd: string,
		shell: string | undefined,
		reload: boolean,
		signal: AbortSignal,
	) {
		const root = await waitFor(this.#flakeRoot(cwd), signal);
		for (;;) {
			const identity = await waitFor(
				fingerprint(root, shell).catch((error) => {
					this.#invalidateReady(root);
					throw error;
				}),
				signal,
			);
			signal.throwIfAborted();
			const current = this.#slots.get(root);
			if (current?.kind === "ready" && !reload && current.identity === identity)
				return current.env;
			if (current?.kind === "activating") {
				if (
					!current.controller.signal.aborted &&
					current.identity === identity &&
					(!reload || current.reload)
				)
					return this.#join(current, signal);
				// The next hook must not overlap this one, even if it needs other inputs.
				await this.#join(current, signal).catch(() => signal.throwIfAborted());
				continue;
			}
			host[permitsKey] ??= new Map();
			const permits = host[permitsKey];
			const prior = permits.get(root);
			if (prior) {
				await waitFor(prior, signal);
				continue;
			}
			const controller = new AbortController();
			const result = activate(root, shell, controller.signal)
				.then(
					(env) => {
						this.#slots.set(root, { kind: "ready", identity, env });
						return env;
					},
					(error) => {
						this.#slots.delete(root);
						throw error;
					},
				)
				.finally(() => permits.delete(root));
			permits.set(
				root,
				result.then(
					() => undefined,
					() => undefined,
				),
			);
			const flight: Flight = {
				kind: "activating",
				identity,
				reload,
				result,
				controller,
				waiters: 0,
			};
			this.#slots.set(root, flight);
			this.#prune(root);
			return this.#join(flight, signal);
		}
	}

	async #flakeRoot(cwd: string) {
		let dir = await realpath(cwd);
		for (;;) {
			try {
				await stat(join(dir, "flake.nix"));
				return dir;
			} catch (error) {
				this.#invalidateReady(dir);
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
			const parent = dirname(dir);
			if (parent === dir || (await ifPresent(lstat(join(dir, ".git")))))
				throw new Error(
					'No flake.nix found in the working directory or its worktree. Use devshell: "host" to bypass activation.',
				);
			dir = parent;
		}
	}

	#invalidateReady(root: string) {
		if (this.#slots.get(root)?.kind === "ready") this.#slots.delete(root);
	}

	async #join(flight: Flight, signal: AbortSignal) {
		flight.waiters++;
		try {
			return await waitFor(flight.result, signal);
		} finally {
			if (--flight.waiters === 0) flight.controller.abort();
		}
	}

	#prune(root: string) {
		// Workers can leave deleted worktrees behind. Check old ready entries only on activation.
		for (const [other, entry] of this.#slots) {
			if (other === root || entry.kind !== "ready") continue;
			void stat(join(other, "flake.nix")).catch(
				(error: NodeJS.ErrnoException) => {
					if (error.code === "ENOENT" && this.#slots.get(other) === entry)
						this.#slots.delete(other);
				},
			);
		}
	}
}
