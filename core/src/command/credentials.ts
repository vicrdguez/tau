import { mkdir, open, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
	AuthOperationOptions,
	Credential,
	CredentialStore,
} from "@earendil-works/pi-ai";
import lockfile from "proper-lockfile";

const pending = new Map<string, Promise<void>>();

function credential(logins: Record<string, Credential>, provider: string) {
	return Object.hasOwn(logins, provider) ? logins[provider] : undefined;
}

/** Shares pi's resolved auth.json lock for the entire read, refresh, and write. */
export function piLogins(file: string): CredentialStore {
	const locked = async <T>(
		work: (
			logins: Record<string, Credential>,
			resolved: string,
			check: () => void,
		) => Promise<T>,
		options?: AuthOperationOptions,
	): Promise<T> => {
		options?.signal?.throwIfAborted();
		await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
		try {
			const created = await open(file, "wx", 0o600);
			try {
				await created.writeFile("{}");
			} finally {
				await created.close();
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		const resolved = await realpath(file);
		const previous = pending.get(resolved);
		let done!: () => void;
		const current = new Promise<void>((resolve) => {
			done = resolve;
		});
		pending.set(resolved, current);
		await previous;
		try {
			let compromised: Error | undefined;
			const release = await lockfile.lock(resolved, {
				stale: 30_000,
				retries: { retries: 20, minTimeout: 10, maxTimeout: 2_000 },
				onCompromised: (error) => {
					compromised = error;
				},
			});
			const check = () => {
				if (compromised !== undefined) throw compromised;
				options?.signal?.throwIfAborted();
			};
			try {
				check();
				const text = (await readFile(resolved, "utf8")).replace(/^\uFEFF/, "");
				const logins = text === "" ? {} : JSON.parse(text);
				const result = await work(logins, resolved, check);
				check();
				return result;
			} finally {
				if (compromised === undefined) await release();
			}
		} finally {
			done();
			if (pending.get(resolved) === current) pending.delete(resolved);
		}
	};
	const update = async (
		provider: string,
		change: (
			current: Credential | undefined,
		) => Promise<Credential | undefined>,
		options?: AuthOperationOptions,
	) =>
		locked(async (logins, resolved, check) => {
			const current = credential(logins, provider);
			const next = await change(current);
			check();
			if (next === undefined) return current;
			await writeFile(
				resolved,
				JSON.stringify({ ...logins, [provider]: next }, null, 2),
				{ mode: 0o600 },
			);
			return next;
		}, options);
	return {
		read: (provider, options) =>
			locked(async (logins) => credential(logins, provider), options),
		list: (options) =>
			locked(
				async (logins) =>
					Object.entries(logins).map(([providerId, credential]) => ({
						providerId,
						type: credential.type,
					})),
				options,
			),
		modify: update,
		delete: (provider, options) =>
			locked(async (logins, resolved, check) => {
				check();
				delete logins[provider];
				await writeFile(resolved, JSON.stringify(logins, null, 2), {
					mode: 0o600,
				});
			}, options),
	};
}
