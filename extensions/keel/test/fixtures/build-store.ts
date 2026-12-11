import { BACKGROUND_CONTEXT as ctx } from "tau/chord";
import {
	Codemode,
	CodingTools,
	createRegistry,
	type Storage,
} from "tau/durable";
import { createModels, fauxProvider, openStore } from "tau/testing";
import { extension } from "../../src/extension.ts";
export async function buildStore(storage: Storage, installed = extension) {
	const registry = createRegistry();
	for (const e of [Codemode, CodingTools, installed]) registry.install(e);
	const models = createModels();
	const providers = Object.fromEntries(
		["designer", "coordinator", "worker", "verifier"].map((role) => {
			const p = fauxProvider({ provider: role });
			models.setProvider(p.provider);
			return [role, p] as const;
		}),
	);
	const store = await openStore(
		storage,
		{
			registry,
			models,
			settings: { afterFailedRun: "keep", restartLimit: 10 },
		},
		ctx,
	);

	return { store, providers };
}
