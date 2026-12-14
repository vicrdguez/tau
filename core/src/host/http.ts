import type {
	IncomingMessage,
	RequestListener,
	ServerResponse,
} from "node:http";
import { promisify } from "node:util";
import { constants, gzip } from "node:zlib";
import { compile, obj, str } from "@earendil-works/pi-schema";
import { type Call, calls, type Host } from "./calls.js";
import { type Outcome, refuse, statusOf } from "./refusals.js";
import { BODY_LIMIT } from "./request-limits.js";
import { pipe } from "./streams.js";

const GZIP_THRESHOLD = 8 * 1024;
const compress = promisify(gzip);
const JSON_HEADERS = {
	"Content-Type": "application/json",
	"Cache-Control": "no-store",
	"Tau-Protocol": "1",
};
const LOOPBACK = ["127.0.0.1", "localhost", "[::1]"];
const checkPair = compile(obj({ code: str() }));
type Unknown = {
	readonly unknown: { code: "storage_failed"; message: string };
};

function reply(response: ServerResponse, body: Outcome<unknown> | Unknown) {
	const status =
		"result" in body
			? 200
			: "refused" in body
				? statusOf[body.refused.code]
				: 500;
	response.writeHead(status, JSON_HEADERS);
	response.end(JSON.stringify(body));
}

function acceptsGzip(header: string | undefined): boolean {
	let accepted = false;
	for (const item of header?.split(",") ?? []) {
		const match =
			/^[ \t]*gzip(?:[ \t]*;[ \t]*q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?[ \t]*$/i.exec(
				item,
			);
		if (match === null) continue;
		// An explicit refusal wins even if gzip appears more than once.
		if (match[1] !== undefined && Number(match[1]) === 0) return false;
		accepted = true;
	}
	return accepted;
}

async function replyMetadata(
	response: ServerResponse,
	body: { result: unknown },
	acceptEncoding: string | undefined,
) {
	const json = JSON.stringify(body);
	const large = Buffer.byteLength(json) >= GZIP_THRESHOLD;
	const encoded =
		large && acceptsGzip(acceptEncoding)
			? await compress(json, { level: constants.Z_BEST_SPEED })
			: undefined;
	response.writeHead(200, {
		...JSON_HEADERS,
		...(large ? { Vary: "Accept-Encoding" } : {}),
		...(encoded === undefined ? {} : { "Content-Encoding": "gzip" }),
	});
	response.end(encoded ?? json);
}

const hostname = (value: string) => value.replace(/:\d+$/, "").toLowerCase();

async function readBody(
	request: IncomingMessage,
	limit = BODY_LIMIT,
): Promise<Outcome<unknown>> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of request as AsyncIterable<Buffer>) {
		size += chunk.length;
		if (size <= limit) chunks.push(chunk);
	}
	if (size > limit)
		return refuse("too_large", `The body is over ${limit / BODY_LIMIT} MiB.`);
	let body: unknown;
	try {
		body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	} catch {
		return refuse("bad_request", "The body is not JSON.", {
			errors: [{ path: "", keyword: "json", message: "must be JSON" }],
		});
	}
	if (typeof body !== "object" || body === null || Array.isArray(body))
		return refuse("bad_request", "The body is not a JSON object.", {
			errors: [{ path: "", keyword: "type", message: "must be object" }],
		});
	return { result: body };
}

/** The HTTP side of the server: one POST per call, and an event stream for a watch. */
export function handler(
	host: Host,
	allowedHosts: readonly string[],
): RequestListener {
	const allowed = new Set([
		...LOOPBACK,
		...allowedHosts.map((h) => h.toLowerCase()),
	]);
	const sameSite = (request: IncomingMessage) => {
		const header = request.headers.host;
		if (header === undefined || !allowed.has(hostname(header))) return false;
		const origin = request.headers.origin;
		if (origin === undefined) return true;
		try {
			return allowed.has(new URL(origin).hostname.toLowerCase());
		} catch {
			return false;
		}
	};
	const route = async (request: IncomingMessage, response: ServerResponse) => {
		if (!sameSite(request))
			return reply(
				response,
				refuse("unauthorized", "This Host or Origin is not allowed."),
			);
		const name = /^\/v1\/([A-Za-z]*)$/.exec(request.url ?? "")?.[1];
		if (name === "pair" && request.method === "POST") {
			const body = await readBody(request);
			if ("refused" in body) return reply(response, body);
			const parsed = checkPair.validate(body.result);
			if (!parsed.ok)
				return reply(
					response,
					refuse("bad_request", "The body does not fit the call.", {
						errors: parsed.errors,
					}),
				);
			const paired = await host.devices.pair(parsed.value.code);
			return reply(
				response,
				paired === undefined
					? refuse("unauthorized", "That code does not work.")
					: { result: paired },
			);
		}
		const device = host.devices.authenticate(request.headers.authorization);
		if (device === undefined)
			return reply(
				response,
				refuse("unauthorized", "Send a valid device token."),
			);
		const call: Call | undefined =
			request.method === "POST" &&
			name !== undefined &&
			Object.hasOwn(calls, name)
				? calls[name]
				: undefined;
		if (call === undefined)
			return reply(
				response,
				refuse("unknown_call", `This server has no call ${request.url}.`, {
					calls: Object.keys(calls),
				}),
			);
		const body = await readBody(
			request,
			name === "putAttachment" ? 24 * BODY_LIMIT : BODY_LIMIT,
		);
		if ("refused" in body) return reply(response, body);
		if (!call.stream) {
			// Only these read walks are owned by the connection, never durable work.
			const cancel =
				name === "conversations" || name === "faults"
					? new AbortController()
					: undefined;
			const onClose = () => cancel?.abort();
			if (cancel !== undefined) {
				if (response.destroyed) return;
				response.once("close", onClose);
			}
			try {
				const outcome = await call.dispatch(
					host,
					device,
					body.result,
					cancel?.signal,
				);
				if (response.destroyed) return;
				return (name === "conversations" || name === "models") &&
					"result" in outcome
					? replyMetadata(response, outcome, request.headers["accept-encoding"])
					: reply(response, outcome);
			} finally {
				if (cancel !== undefined) response.off("close", onClose);
			}
		}
		const opened = await call.dispatch(host, device, body.result);
		if (response.destroyed) {
			if ("result" in opened) await opened.result.stop();
			return;
		}
		if ("refused" in opened) return reply(response, opened);
		if (
			host.devices.authenticate(request.headers.authorization) === undefined
		) {
			await opened.result.stop();
			return reply(response, refuse("unauthorized", "The device was revoked."));
		}
		pipe(opened.result, response, (end) => host.devices.attach(device, end));
	};
	return (request, response) => {
		route(request, response).catch((error: unknown) => {
			if (response.destroyed) return;
			if (response.headersSent) return response.destroy();
			reply(response, {
				unknown: {
					code: "storage_failed",
					message: error instanceof Error ? error.message : String(error),
				},
			});
		});
	};
}
