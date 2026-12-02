import { createProvider, type Api, type Model, type Provider, type SimpleStreamOptions, type StreamFunction } from "@earendil-works/pi-ai";
import { ANTIGRAVITY_API, ANTIGRAVITY_PROVIDER } from "./constants.ts";

const SHARED_MODEL_FIELDS = {
	api: ANTIGRAVITY_API,
	provider: ANTIGRAVITY_PROVIDER,
	baseUrl: "",
	input: ["text", "image"],
	// Pi-required placeholders, not prices: the Antigravity CLI's own auth/routing
	// determines charges. Server pricing and the client catalog report unpriced.
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	reasoning: true,
	// ACP exposes thought_level: low | medium | high | xhigh (max maps to xhigh).
	thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "xhigh" },
	contextWindow: 1_048_576,
	maxTokens: 65_536,
} satisfies Omit<Model<Api>, "id" | "name">;

const HIGH_MAX_THINKING_MAP = {
	off: null,
	minimal: null,
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: null,
	max: null,
} as const;

/** Base model IDs matching `agy acp` `configOptions` (`model` + `thought_level`). */
export const ANTIGRAVITY_MODELS: readonly Model<Api>[] = [
	{ ...SHARED_MODEL_FIELDS, id: "gemini-4-neon", name: "Gemini 4 Neon" },
	{ ...SHARED_MODEL_FIELDS, id: "gemini-4-carbon", name: "Gemini 4 Carbon", thinkingLevelMap: HIGH_MAX_THINKING_MAP },
	{ ...SHARED_MODEL_FIELDS, id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
	{ ...SHARED_MODEL_FIELDS, id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)", thinkingLevelMap: HIGH_MAX_THINKING_MAP },
	{ ...SHARED_MODEL_FIELDS, id: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)", thinkingLevelMap: HIGH_MAX_THINKING_MAP },
	{ ...SHARED_MODEL_FIELDS, id: "gemini-pro-orchestrator-argon", name: "Orchestrator (Argon)", thinkingLevelMap: HIGH_MAX_THINKING_MAP },
	{ ...SHARED_MODEL_FIELDS, id: "claude-opus-5-5", name: "Claude Opus 5.5", thinkingLevelMap: HIGH_MAX_THINKING_MAP, contextWindow: 1_000_000 },
	{ ...SHARED_MODEL_FIELDS, id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", thinkingLevelMap: HIGH_MAX_THINKING_MAP, contextWindow: 1_000_000 },
];

export function createAntigravityProvider(streamSimple: StreamFunction<Api, SimpleStreamOptions>): Provider {
	return createProvider({
		id: ANTIGRAVITY_PROVIDER,
		name: "Antigravity",
		auth: { apiKey: { name: "Antigravity CLI", resolve: async () => ({ auth: {}, source: "agy CLI" }) } },
		models: ANTIGRAVITY_MODELS,
		api: { stream: streamSimple, streamSimple },
	});
}
