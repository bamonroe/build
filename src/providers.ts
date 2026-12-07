/**
 * Where a model reference actually points, and what it costs to get there.
 *
 * The verifier does not have to live on the same machine as the worker. On a
 * single GPU it usually should not: a local verifier evicts the worker on every
 * task, and the reload dominates the run. A small hosted model removes that
 * contention entirely and is genuinely independent of the worker, which is the
 * property the whole check rests on.
 *
 * The trade is real and worth stating plainly: a hosted verifier sends the task
 * text, the changed file list and the diff to a third party, and it is metered.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { Config } from "./config.ts";
import { splitModelRef } from "./config.ts";
import { piCompleter } from "./picall.ts";
import { chatCompleter, type Completer } from "./verify.ts";

export interface Endpoint {
	provider: string;
	model: string;
	baseUrl: string;
	apiKey: string;
	headers?: Record<string, string>;
	maxTokens?: number;
	/** Extra top-level request fields: sampling, and reasoning effort where honoured. */
	params?: Record<string, unknown>;
	/** True when the request leaves this machine. */
	remote: boolean;
	/** Set when the endpoint cannot be used as configured; the reason is user-facing. */
	problem?: string;
	/**
	 * No endpoint of this driver's: the call goes through pi, on pi's own login
	 * (picall.ts). Whether pi has that login is the doctor's to check.
	 */
	viaPi?: boolean;
}

interface RemoteProvider {
	baseUrl: string;
	/** Environment variables to check, in order, before falling back to pi's auth file. */
	envVars: string[];
	/** pi stores credentials per provider id in ~/.pi/agent/auth.json. */
	authKey: string;
	label: string;
	/** Extra headers the endpoint requires. */
	headers?: () => Record<string, string>;
}

/**
 * opencode-go refuses requests without a session id, so it can route them to a
 * warm shard. One id per process is the right granularity: a loop's verify
 * calls are the same conversation as far as routing cares.
 */
let goSessionId: string | undefined;
function opencodeGoSession(): string {
	goSessionId ??= `build-${crypto.randomUUID()}`;
	return goSessionId;
}

export const REMOTE_PROVIDERS: Record<string, RemoteProvider> = {
	opencode: {
		baseUrl: "https://opencode.ai/zen/v1",
		envVars: ["OPENCODE_API_KEY"],
		authKey: "opencode",
		label: "OpenCode Zen",
	},
	"opencode-go": {
		baseUrl: "https://opencode.ai/zen/go/v1",
		envVars: ["OPENCODE_API_KEY"],
		authKey: "opencode-go",
		label: "OpenCode Go",
		headers: () => ({ "x-opencode-session": opencodeGoSession() }),
	},
};

function readPiAuth(): Record<string, unknown> | undefined {
	return readPiJson("auth.json");
}

/** A JSON file in pi's config dir, or undefined when it is missing or unreadable. */
function readPiJson(name: string): Record<string, unknown> | undefined {
	const home = process.env.HOME;
	if (!home) return undefined;
	const file = path.join(process.env.PI_CONFIG_DIR ?? path.join(home, ".pi", "agent"), name);
	try {
		return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
	} catch {
		// No such file, or not readable. Environment variables are still an option.
		return undefined;
	}
}

/**
 * Custom providers registered in pi's models.json with their own `apiKey`. pi
 * needs nothing else to call them — a local proxy such as claude_shim keeps its
 * (dummy) key there and never appears in auth.json.
 */
function piModelsProviders(): string[] {
	const providers = readPiJson("models.json")?.providers;
	if (!providers || typeof providers !== "object") return [];
	return Object.entries(providers as Record<string, unknown>)
		.filter(([, entry]) => {
			const key = (entry as { apiKey?: unknown } | null)?.apiKey;
			return typeof key === "string" && key.trim() !== "";
		})
		.map(([name]) => name);
}

/** pi's credential store, so a key set up once with pi is not set up again here. */
export function piAuthKey(provider: string): string | undefined {
	const entry = readPiAuth()?.[provider];
	if (typeof entry === "string") return entry.trim() || undefined;
	if (entry && typeof entry === "object") {
		const key = (entry as { key?: unknown }).key;
		if (typeof key === "string" && key.trim()) return key;
	}
	return undefined;
}

/**
 * Providers pi holds credentials for, whatever their shape. A subscription
 * login stores an OAuth entry with no `key` field, so `piAuthKey` cannot answer
 * "is this provider usable" for the worker — only pi itself uses that token.
 * A custom provider whose key sits in models.json counts too.
 */
export function piAuthProviders(): string[] {
	return [...new Set([...Object.keys(readPiAuth() ?? {}), ...piModelsProviders()])];
}

export function resolveApiKey(provider: string): string | undefined {
	const remote = REMOTE_PROVIDERS[provider];
	if (!remote) return undefined;
	for (const name of remote.envVars) {
		const value = process.env[name];
		if (value?.trim()) return value.trim();
	}
	return piAuthKey(remote.authKey);
}

/**
 * Resolve a "provider/model" reference into something callable. Never throws:
 * an unusable reference comes back with `problem` set so `build doctor` can
 * report it as a check rather than a stack trace.
 */
export function endpointFor(ref: string, config: Config): Endpoint {
	const { provider, model } = splitModelRef(ref);

	if (provider === "ollama") {
		const { temperature, top_p, presence_penalty, reasoning_effort, max_tokens } = config.ollama;
		return {
			provider,
			model,
			baseUrl: config.ollama.base_url,
			apiKey: "ollama",
			maxTokens: max_tokens,
			// In a pi session the extension reaches a local verifier through pi's
			// model registry, which applies ~/.pi/agent/models.json. From the CLI
			// there is no registry, so the tuning that file carries has to be
			// stated here or this path silently runs untuned. Keep the two in step.
			params: {
				temperature,
				top_p,
				presence_penalty,
				...(reasoning_effort ? { reasoning_effort } : {}),
			},
			remote: false,
		};
	}

	const remote = REMOTE_PROVIDERS[provider];
	if (!remote) {
		// Any other provider is asked through pi, which holds its login — how a
		// subscription such as openai-codex, with no API key, can verify.
		return { provider, model, baseUrl: "", apiKey: "", remote: true, viaPi: true };
	}

	const apiKey = resolveApiKey(provider);
	return {
		provider,
		model,
		baseUrl: remote.baseUrl,
		apiKey: apiKey ?? "",
		headers: remote.headers?.(),
		maxTokens: HOSTED_VERDICT_TOKENS,
		remote: true,
		problem: apiKey
			? undefined
			: `no API key for ${remote.label} — set ${remote.envVars[0]} or run: pi auth check --provider ${remote.authKey}`,
	};
}

/**
 * The output cap on a hosted verifier's reply. A reasoning model's thinking and
 * its verdict share this budget and are both billed as output, but a check pays
 * only for what it writes, so the cap is a ceiling rather than a spend. At 4096
 * a hard check (DeepSeek V4.1 Flash weighing a large diff) ran out mid-thought
 * and never wrote its verdict, which cost a whole retry of the task instead.
 */
export const HOSTED_VERDICT_TOKENS = 32000;

/**
 * A completer for the given reference. A broken reference yields a completer
 * that rejects, so the failure lands inside `verify`'s own error handling and
 * fails the task closed instead of escaping as an unhandled throw.
 */
export function completerFor(ref: string, config: Config, signal?: AbortSignal): Completer {
	const endpoint = endpointFor(ref, config);
	if (endpoint.problem) {
		const reason = endpoint.problem;
		return async () => {
			throw new Error(reason);
		};
	}
	if (endpoint.viaPi) return piCompleter(endpoint.provider, endpoint.model, { signal });
	return chatCompleter({
		baseUrl: endpoint.baseUrl,
		model: endpoint.model,
		apiKey: endpoint.apiKey,
		headers: endpoint.headers,
		maxTokens: endpoint.maxTokens,
		params: endpoint.params,
		signal,
	});
}
