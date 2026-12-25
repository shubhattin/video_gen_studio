import { createOpenAI } from "@ai-sdk/openai";
import { createGateway } from "ai";
import { env } from "../_generated/server";

function normalizeSecret(value: string | undefined): string | undefined {
	if (!value) {
		return undefined;
	}
	const trimmed = value.trim();
	if (
		(trimmed.startsWith('"') && trimmed.endsWith('"')) ||
		(trimmed.startsWith("'") && trimmed.endsWith("'"))
	) {
		return trimmed.slice(1, -1).trim();
	}
	return trimmed;
}

export function requireEnv(name: string, value: string | undefined): string {
	const normalized = normalizeSecret(value);
	if (!normalized) {
		throw new Error(
			`${name} is not configured in the Convex deployment environment. Set it with: bunx convex env set ${name}`,
		);
	}
	return normalized;
}

export function getOpenAIProvider() {
	return createOpenAI({
		apiKey: requireEnv("OPENAI_API_KEY", env.OPENAI_API_KEY),
	});
}

/**
 * Vercel AI Gateway provider (LLMs + async video).
 *
 * Convex actions run outside Vercel, so there is no Vercel OIDC token here —
 * the Gateway API key must be set on the Convex deployment.
 */
export function getGatewayProvider() {
	return createGateway({
		apiKey: requireEnv("AI_GATEWAY_API_KEY", env.AI_GATEWAY_API_KEY),
	});
}

/**
 * Gateway language model. Pass reasoning effort with the AI SDK top-level
 * `reasoning` call option — the Gateway forwards it to every provider.
 */
export function gatewayLanguageModel(modelId: string) {
	return getGatewayProvider()(modelId);
}

/**
 * OpenRouter key — only for Lyria music and Gemini Omni video, which Vercel
 * AI Gateway does not serve (Omni is a language model there).
 */
export function getOpenRouterApiKey() {
	return requireEnv("OPENROUTER_API_KEY", env.OPENROUTER_API_KEY);
}
