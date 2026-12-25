import {
	type GatewayVideoModelId,
	HAPPYWAN_GATEWAY_ID,
	KLING_3_0_I2V_GATEWAY_ID,
	KLING_3_0_T2V_GATEWAY_ID,
	MINIMAX_H3_MAX_GATEWAY_ID,
	SEEDANCE_2_0_FAST_GATEWAY_ID,
	SEEDANCE_2_0_GATEWAY_ID,
	SEEDANCE_2_5_GATEWAY_ID,
	SEEDANCE_2_6_GATEWAY_ID,
	VEO_3_1_LITE_GATEWAY_ID,
	WAN_2_6_I2V_GATEWAY_ID,
	WAN_2_6_R2V_GATEWAY_ID,
	WAN_2_6_T2V_GATEWAY_ID,
	WAN_2_7_R2V_GATEWAY_ID,
	WAN_2_7_T2V_GATEWAY_ID,
} from "./gatewayModelIds";
import {
	type AspectRatio,
	MODEL_CAPABILITY_PROFILES,
	type ResolutionLabel,
	type VideoModelId,
	videoTokensForClip,
} from "./modelCatalog";
import { type VideoParams, validateVideoParams } from "./schemas";

/**
 * OpenRouter video model for Gemini Omni. Vercel AI Gateway lists Omni as a
 * language model and rejects it as a video model (verified: HTTP 400 "is a
 * language model, not a video model"), so it stays on OpenRouter.
 */
export const OPENROUTER_GEMINI_OMNI_MODEL_ID = "google/gemini-omni-1.2-flash";

export const VERCEL_AI_GATEWAY_PROVIDER = "vercel-ai-gateway";
export const OPENROUTER_PROVIDER = "openrouter";
export type VideoProvider =
	| typeof VERCEL_AI_GATEWAY_PROVIDER
	| typeof OPENROUTER_PROVIDER;

export type VideoRoute =
	| {
			provider: typeof VERCEL_AI_GATEWAY_PROVIDER;
			providerModelId: GatewayVideoModelId;
	  }
	| { provider: typeof OPENROUTER_PROVIDER; providerModelId: string };

type JsonPrimitive = string | number | boolean | null;

/** Provider-neutral video request; `videoProviders.ts` turns it into an API call. */
export type AdaptedVideoRequest = {
	/** App-level model ID (stored in the DB / shown in the UI). */
	modelId: VideoModelId;
	route: VideoRoute;
	prompt: string;
	durationSeconds: number;
	/** Omitted for providers that derive it from `resolution` (Wan 2.6). */
	aspectRatio?: AspectRatio;
	resolutionLabel: ResolutionLabel;
	/**
	 * `{width}x{height}` the Gateway provider maps onto the requested tier.
	 * Omitted for Kling (resolution follows the Std/Pro mode) and OpenRouter,
	 * which takes `resolutionLabel` ("720p") directly.
	 */
	resolution?: `${number}x${number}`;
	/** Omitted for audio-always-on and video-only models. */
	generateAudio?: boolean;
	firstFrameUrl?: string;
	lastFrameUrl?: string;
	referenceUrls?: string[];
	providerOptions?: Record<string, Record<string, JsonPrimitive>>;
};

export type AdaptedVideoRequestResult = {
	request: AdaptedVideoRequest;
	warnings: string[];
};

/** Fit prompt under provider limits (Kling rejects >2500 chars). */
export function fitPromptToLimit(
	prompt: string,
	maxChars: number,
): { prompt: string; truncated: boolean } {
	const trimmed = prompt.trim();
	if (trimmed.length <= maxChars) {
		return { prompt: trimmed, truncated: false };
	}
	const budget = Math.max(1, maxChars - 1);
	let sliced = trimmed.slice(0, budget);
	const lastSpace = sliced.lastIndexOf(" ");
	if (lastSpace > Math.floor(budget * 0.6)) {
		sliced = sliced.slice(0, lastSpace);
	}
	return { prompt: `${sliced.trimEnd()}…`, truncated: true };
}

/**
 * Pick the exact provider model for an app-level model. Several app models
 * are split by mode on the Gateway (Wan, Kling), so the choice depends on
 * whether a first frame or reference images are actually sent.
 */
export function resolveVideoRoute(
	modelId: VideoModelId,
	inputs: { hasFirstFrame: boolean; hasReferences: boolean },
): VideoRoute {
	const gateway = (providerModelId: GatewayVideoModelId): VideoRoute => ({
		provider: VERCEL_AI_GATEWAY_PROVIDER,
		providerModelId,
	});
	switch (modelId) {
		case "alibaba/happywan":
			return gateway(HAPPYWAN_GATEWAY_ID);
		case "alibaba/wan-2.6":
			return gateway(
				inputs.hasFirstFrame
					? WAN_2_6_I2V_GATEWAY_ID
					: inputs.hasReferences
						? WAN_2_6_R2V_GATEWAY_ID
						: WAN_2_6_T2V_GATEWAY_ID,
			);
		case "alibaba/wan-2.7":
			return gateway(
				inputs.hasReferences ? WAN_2_7_R2V_GATEWAY_ID : WAN_2_7_T2V_GATEWAY_ID,
			);
		case "bytedance/seedance-2.6":
			return gateway(SEEDANCE_2_6_GATEWAY_ID);
		case "bytedance/seedance-2.5":
			return gateway(SEEDANCE_2_5_GATEWAY_ID);
		case "bytedance/seedance-2.0":
			return gateway(SEEDANCE_2_0_GATEWAY_ID);
		case "bytedance/seedance-2.0-fast":
			return gateway(SEEDANCE_2_0_FAST_GATEWAY_ID);
		case "google/veo-3.1-lite":
			return gateway(VEO_3_1_LITE_GATEWAY_ID);
		case "kwaivgi/kling-v3.0-std":
		case "kwaivgi/kling-v3.0-pro":
			return gateway(
				inputs.hasFirstFrame ? KLING_3_0_I2V_GATEWAY_ID : KLING_3_0_T2V_GATEWAY_ID,
			);
		case "minimax/hailuo-3-max":
			return gateway(MINIMAX_H3_MAX_GATEWAY_ID);
		case "google/gemini-omni-1.2-flash":
			return {
				provider: OPENROUTER_PROVIDER,
				providerModelId: OPENROUTER_GEMINI_OMNI_MODEL_ID,
			};
	}
}

/** Kling Std / Pro are one Gateway model each (t2v / i2v); the mode picks the tier. */
export function klingModeForModel(modelId: string): "std" | "pro" | undefined {
	if (modelId === "kwaivgi/kling-v3.0-std") return "std";
	if (modelId === "kwaivgi/kling-v3.0-pro") return "pro";
	return undefined;
}

type Size = `${number}x${number}`;
type SizeTable = Partial<
	Record<ResolutionLabel, Partial<Record<AspectRatio, Size>>>
>;

/**
 * Sizes the Gateway's ByteDance / Vertex providers map to each tier
 * (aspect ratio is sent separately, so only the tier really matters).
 */
const STANDARD_SIZES: SizeTable = {
	"360p": { "16:9": "640x360", "9:16": "360x640" },
	"480p": {
		"16:9": "854x480",
		"9:16": "480x854",
		"1:1": "640x640",
		"4:3": "752x560",
		"3:4": "560x752",
		"21:9": "992x432",
		"9:21": "432x992",
	},
	"720p": {
		"16:9": "1280x720",
		"9:16": "720x1280",
		"1:1": "960x960",
		"4:3": "1112x834",
		"3:4": "834x1112",
		"21:9": "1470x630",
		"9:21": "630x1470",
	},
	"1080p": {
		"16:9": "1920x1080",
		"9:16": "1080x1920",
		"1:1": "1440x1440",
		"4:3": "1664x1248",
		"3:4": "1248x1664",
		"21:9": "2206x946",
		"9:21": "946x2206",
	},
	"4K": {
		"16:9": "3840x2160",
		"9:16": "2160x3840",
		"1:1": "2880x2880",
		"4:3": "3326x2494",
		"3:4": "2494x3326",
		"21:9": "4398x1886",
	},
};

/**
 * Alibaba (HappyWan / Wan) only recognises these exact sizes. Anything else
 * is silently dropped and the provider default (1080P) is used — verified
 * live: `854x480` on HappyWan rendered 1920×1080 at 4× the 480p price,
 * `832x480` rendered and billed 480p.
 */
const ALIBABA_SIZES: SizeTable = {
	"480p": { "16:9": "832x480", "9:16": "480x832", "1:1": "624x624" },
	"720p": {
		"16:9": "1280x720",
		"9:16": "720x1280",
		"1:1": "960x960",
		"4:3": "1088x832",
		"3:4": "832x1088",
	},
	"1080p": {
		"16:9": "1920x1080",
		"9:16": "1080x1920",
		"1:1": "1440x1440",
		"4:3": "1632x1248",
		"3:4": "1248x1632",
	},
};

/** MiniMax H3 Max renders 480P or 768P; our "720p" option is its 768P tier. */
const MINIMAX_SIZES: SizeTable = {
	"480p": {
		"16:9": "854x480",
		"9:16": "480x854",
		"1:1": "480x480",
		"4:3": "640x480",
		"3:4": "480x640",
		"21:9": "1120x480",
	},
	"720p": {
		"16:9": "1366x768",
		"9:16": "768x1366",
		"1:1": "768x768",
		"4:3": "1024x768",
		"3:4": "768x1024",
		"21:9": "1792x768",
	},
};
const MINIMAX_RESOLUTION_TIER: Partial<Record<ResolutionLabel, string>> = {
	"480p": "480P",
	"720p": "768P",
};

function sizeFrom(
	table: SizeTable,
	resolution: ResolutionLabel,
	aspectRatio: AspectRatio,
): Size | undefined {
	const tier = table[resolution];
	// Tiered providers take the aspect ratio separately, so the tier's
	// landscape size is a safe stand-in for ratios without a listed size.
	return tier?.[aspectRatio] ?? tier?.["16:9"];
}

/** `{width}x{height}` to send to the Gateway for this model, or undefined to omit. */
export function gatewayResolutionFor(
	modelId: VideoModelId,
	resolution: ResolutionLabel,
	aspectRatio: AspectRatio,
): Size | undefined {
	switch (MODEL_CAPABILITY_PROFILES[modelId].family) {
		case "kling":
			// Kling v3.0 ignores `resolution` (warns); Std/Pro mode decides.
			return undefined;
		case "alibaba":
			return sizeFrom(ALIBABA_SIZES, resolution, aspectRatio);
		case "minimax":
			return sizeFrom(MINIMAX_SIZES, resolution, aspectRatio);
		default:
			return sizeFrom(STANDARD_SIZES, resolution, aspectRatio);
	}
}

/** Gateway docs: Alibaba negative prompts are capped at 500 characters. */
const ALIBABA_NEGATIVE_PROMPT_MAX = 500;

export function adaptVideoRequest(args: {
	params: VideoParams;
	fallbackPrompt: string;
	firstFrameUrl?: string | null;
	lastFrameUrl?: string | null;
	referenceUrls?: string[];
}): AdaptedVideoRequestResult {
	const validated = validateVideoParams(args.params);
	const modelId = validated.modelId as VideoModelId;
	const profile = MODEL_CAPABILITY_PROFILES[modelId];
	const warnings: string[] = [];
	const rawPrompt = validated.prompt?.trim() || args.fallbackPrompt;
	const fitted = fitPromptToLimit(rawPrompt, profile.maxPromptChars);
	if (fitted.truncated) {
		warnings.push(
			`Prompt truncated to ${profile.maxPromptChars} characters for ${modelId}.`,
		);
	}

	if (profile.requiresFirstFrame && !args.firstFrameUrl) {
		throw new Error("This model requires a first-frame reference image.");
	}

	let firstFrameUrl: string | undefined;
	let lastFrameUrl: string | undefined;
	if (args.firstFrameUrl) {
		if (!profile.supportsFirstFrame) {
			warnings.push("First-frame image ignored — model does not support it.");
		} else {
			firstFrameUrl = args.firstFrameUrl;
		}
	}
	if (args.lastFrameUrl) {
		if (!profile.supportsLastFrame) {
			warnings.push("Last-frame image ignored — model does not support it.");
		} else if (!firstFrameUrl) {
			// Providers fail the whole job ("Frame interpolation requires both
			// an input image and a last frame") when a last frame arrives
			// without a first frame — skip it instead of burning a generation.
			warnings.push(
				"Last-frame image ignored — a first frame is required whenever a last frame is used (frame interpolation needs both). Tag a first-frame image to enable it.",
			);
		} else {
			lastFrameUrl = args.lastFrameUrl;
		}
	}

	let referenceUrls: string[] | undefined;
	const refs = (args.referenceUrls ?? []).filter(Boolean);
	if (refs.length > 0) {
		if (!profile.supportsInputReferences) {
			warnings.push(
				"Extra reference images ignored — model does not support reference images.",
			);
		} else if (firstFrameUrl) {
			// Frames and references cannot be combined in one request.
			warnings.push(
				"Extra style references were skipped because first/last frames take precedence.",
			);
		} else {
			referenceUrls = refs.slice(0, profile.maxInputReferences);
			if (refs.length > profile.maxInputReferences) {
				warnings.push(
					`Only the first ${profile.maxInputReferences} reference images were sent.`,
				);
			}
		}
	}

	const route = resolveVideoRoute(modelId, {
		hasFirstFrame: Boolean(firstFrameUrl),
		hasReferences: Boolean(referenceUrls?.length),
	});
	const resolutionLabel = validated.resolution as ResolutionLabel;
	const aspectRatio = validated.aspectRatio as AspectRatio;

	const request: AdaptedVideoRequest = {
		modelId,
		route,
		prompt: fitted.prompt,
		durationSeconds: validated.durationSeconds,
		aspectRatio,
		resolutionLabel,
		...(firstFrameUrl ? { firstFrameUrl } : {}),
		...(lastFrameUrl ? { lastFrameUrl } : {}),
		...(referenceUrls?.length ? { referenceUrls } : {}),
	};

	if (route.provider === VERCEL_AI_GATEWAY_PROVIDER) {
		request.resolution = gatewayResolutionFor(
			modelId,
			resolutionLabel,
			aspectRatio,
		);
		// Wan 2.6 encodes the aspect ratio in its size and warns on `aspectRatio`;
		// MiniMax derives it from the frame image when one is sent.
		if (
			route.providerModelId === WAN_2_6_T2V_GATEWAY_ID ||
			route.providerModelId === WAN_2_6_R2V_GATEWAY_ID ||
			route.providerModelId === WAN_2_6_I2V_GATEWAY_ID ||
			(profile.family === "minimax" && firstFrameUrl)
		) {
			delete request.aspectRatio;
		}
	}

	// Audio-always-on models ignore or reject the flag, so omit it.
	if (profile.supportsAudio && !profile.audioAlwaysOn) {
		request.generateAudio = validated.generateAudio ?? false;
	}

	const providerOptions: AdaptedVideoRequest["providerOptions"] = {};
	const negativePrompt = profile.supportsNegativePrompt
		? validated.negativePrompt?.trim()
		: undefined;
	const klingMode = klingModeForModel(modelId);
	if (klingMode) {
		providerOptions.klingai = { mode: klingMode };
		if (negativePrompt) providerOptions.klingai.negativePrompt = negativePrompt;
		if (validated.cfgScale != null) {
			providerOptions.klingai.cfgScale = validated.cfgScale;
		}
	} else if (profile.family === "alibaba" && negativePrompt) {
		let value = negativePrompt;
		if (value.length > ALIBABA_NEGATIVE_PROMPT_MAX) {
			value = fitPromptToLimit(value, ALIBABA_NEGATIVE_PROMPT_MAX).prompt;
			warnings.push(
				`Negative prompt truncated to ${ALIBABA_NEGATIVE_PROMPT_MAX} characters.`,
			);
		}
		providerOptions.alibaba = { negativePrompt: value };
	} else if (profile.family === "google" && negativePrompt) {
		providerOptions.vertex = { negativePrompt };
	} else if (profile.family === "minimax") {
		const tier = MINIMAX_RESOLUTION_TIER[resolutionLabel];
		if (tier) providerOptions.minimax = { resolution: tier };
	}
	if (Object.keys(providerOptions).length > 0) {
		request.providerOptions = providerOptions;
	}

	return { request, warnings };
}

export function estimateVideoCostUsd(params: VideoParams): number | null {
	let validated: VideoParams;
	try {
		validated = validateVideoParams(params);
	} catch {
		return null;
	}
	const profile = MODEL_CAPABILITY_PROFILES[validated.modelId as VideoModelId];
	const resolution = validated.resolution as ResolutionLabel;
	const usdPerMillionTokens = profile.videoTokenUsdPerMillion?.[resolution];
	if (usdPerMillionTokens != null) {
		return (
			(videoTokensForClip(resolution, validated.durationSeconds) *
				usdPerMillionTokens) /
			1_000_000
		);
	}
	const flatRate = profile.usdPerSecondByResolution?.[resolution];
	if (flatRate != null) {
		return flatRate * validated.durationSeconds;
	}
	if (!profile.fallbackEstimateUsdPerSecond) {
		return null;
	}
	const perSecond =
		validated.generateAudio && profile.supportsAudio
			? (profile.fallbackEstimateUsdPerSecondWithAudio ??
				profile.fallbackEstimateUsdPerSecond)
			: profile.fallbackEstimateUsdPerSecond;
	return perSecond * validated.durationSeconds;
}
