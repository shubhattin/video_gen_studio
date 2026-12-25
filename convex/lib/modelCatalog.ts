/**
 * App-level video model catalog. These IDs are stored on plans, runs and
 * gallery videos and shown in the UI; `videoAdapters.ts` maps each one onto
 * the exact Vercel AI Gateway model ID (`gatewayModelIds.ts`). Models no
 * longer offered (Runway Gen-4.5, Gemini Omni 1.2 Flash) may still appear on
 * existing gallery videos and plans — look them up with `isVideoModelId`.
 */
export const VIDEO_MODEL_IDS = [
	"alibaba/wan-2.6",
	"alibaba/wan-2.7",
	"alibaba/happywan",
	"bytedance/seedance-2.6",
	"bytedance/seedance-2.5",
	"bytedance/seedance-2.0",
	"bytedance/seedance-2.0-fast",
	"google/veo-3.1-lite",
	"kwaivgi/kling-v3.0-pro",
	"kwaivgi/kling-v3.0-std",
	"minimax/hailuo-3-max",
] as const;

export type VideoModelId = (typeof VIDEO_MODEL_IDS)[number];

/** Model new runs, plans and Model Studio drafts start on. */
export const DEFAULT_VIDEO_MODEL_ID: VideoModelId = "alibaba/happywan";

export type VideoModelFamily =
	| "google"
	| "bytedance"
	| "kling"
	| "alibaba"
	| "minimax";

export const VIDEO_MODEL_FAMILY_META: Record<
	VideoModelFamily,
	{ label: string; order: number }
> = {
	google: { label: "Google", order: 1 },
	bytedance: { label: "ByteDance", order: 2 },
	kling: { label: "Kling", order: 3 },
	alibaba: { label: "Alibaba", order: 4 },
	minimax: { label: "MiniMax", order: 5 },
};

export {
	PLANNER_MODEL_ID,
	TITLE_MODEL_ID,
	VIDEO_PROMPT_SUMMARIZER_MODEL_ID,
} from "./gatewayModelIds";

/**
 * Reasoning effort for planner / reasoning LLM calls. Sent as the AI SDK
 * top-level `reasoning` call option; Vercel AI Gateway maps it onto each
 * provider's native control (OpenAI effort, Gemini thinking level, …).
 */
export type LlmReasoningLevel =
	| "none"
	| "minimal"
	| "low"
	| "medium"
	| "high"
	| "xhigh";
export const LLM_REASONING_LEVEL: LlmReasoningLevel = "low";
/** Title / prompt-compression calls: keep reasoning off. */
export const LLM_NO_REASONING_LEVEL: LlmReasoningLevel = "none";

// Image Gen
// export const REFERENCE_IMAGE_MODEL_ID = "gpt-image-2";
export const REFERENCE_IMAGE_MODEL_ID = "gpt-image-2.5-sunburst";

/** Show character counter/meter in Model Studio when prompt usage >= this % of model limit. */
export const PROMPT_METER_THRESHOLD_PERCENT = 93;
/** Interval between status checks while an action polls a video job in-process. */
export const VIDEO_POLLING_INTERVAL = 4000;
/**
 * Max time ONE action spends polling a video job before it schedules a
 * continuation action and exits. Convex Node actions die at 10 minutes; an
 * 8-minute poll window leaves headroom for submit + download + R2 upload +
 * DB writes. Continuations reschedule indefinitely until the job reaches a
 * terminal state, so expensive generations are never wasted.
 */
export const POLL_RETRY_EVENT_MS = 8 * 60 * 1000;
/**
 * When the Gateway will call our webhook on completion, the polling fallback
 * only checks this often (one status call per scheduled action) instead of
 * holding an action open — it exists to catch dropped or delayed webhooks.
 */
export const VIDEO_WEBHOOK_FALLBACK_POLL_MS = 60 * 1000;

export type AspectRatio =
	| "16:9"
	| "9:16"
	| "1:1"
	| "4:3"
	| "3:4"
	| "3:2"
	| "2:3"
	| "21:9"
	| "9:21";
export type ResolutionLabel = "360p" | "480p" | "720p" | "1080p" | "4K";
export type ImageQuality = "low" | "medium" | "high" | "auto";
export type ImageSize = "1024x1024" | "1024x1536" | "1536x1024";

/**
 * Capabilities cross-checked against the Vercel AI Gateway catalog
 * (GET https://ai-gateway.vercel.sh/v1/models → `video_capabilities`) and the
 * Gateway / provider docs.
 */
export interface ModelCapabilityProfile {
	id: VideoModelId;
	displayName: string;
	description: string;
	family: VideoModelFamily;
	requiresFirstFrame: boolean;
	supportsTextToVideo: boolean;
	supportsFirstFrame: boolean;
	supportsLastFrame: boolean;
	supportsInputReferences: boolean;
	maxInputReferences: number;
	aspectRatios: AspectRatio[];
	resolutions: ResolutionLabel[];
	/** Exact allowed durations (`supported_durations_seconds`). */
	supportedDurations: number[];
	supportsAudio: boolean;
	/**
	 * Model always renders an audio track (Wan 2.7). Audio is
	 * forced on and no audio flag is sent to the provider.
	 */
	audioAlwaysOn?: boolean;
	supportsSeed: boolean;
	supportsNegativePrompt: boolean;
	passthroughParams: string[];
	/**
	 * Upstream provider prompt character limit, from each provider's API docs
	 * (and the Gateway's `input_limits.text.max_chars` where published).
	 * Verification links are in the per-model comments below.
	 */
	maxPromptChars: number;
	pricingNotes: string;
	/** Silent / base $/s estimate used for sorting + cost preview. */
	fallbackEstimateUsdPerSecond?: number;
	/** Optional with-audio $/s; defaults to base if omitted. */
	fallbackEstimateUsdPerSecondWithAudio?: number;
	/**
	 * Token-billed models (Seedance): USD per 1M video tokens by output
	 * resolution, mirroring the Gateway's `pricing.video_token_pricing`
	 * (`no_video_input` tier). Audio does not change the rate.
	 * When set, `fallbackEstimateUsdPerSecond` is the 720p rate.
	 */
	videoTokenUsdPerMillion?: Partial<Record<ResolutionLabel, number>>;
	/** Flat $/s by output resolution, for models whose rate varies by size. */
	usdPerSecondByResolution?: Partial<Record<ResolutionLabel, number>>;
	/** Optional with-audio $/s by resolution; defaults to base rate if omitted. */
	usdPerSecondByResolutionWithAudio?: Partial<Record<ResolutionLabel, number>>;
}

/**
 * Output pixels per frame used by token-billed (Seedance) video pricing.
 * Seedance renders 480p as 864×480 (verified on a real output file).
 * 16:9 and 9:16 share the same count; other aspect ratios are approximated.
 */
export const VIDEO_TOKEN_PIXELS_BY_RESOLUTION: Record<ResolutionLabel, number> =
	{
		"360p": 640 * 360,
		"480p": 864 * 480,
		"720p": 1280 * 720,
		"1080p": 1920 * 1080,
		"4K": 3840 * 2160,
	};
/** Seedance renders at 24 fps. */
export const VIDEO_TOKEN_FPS = 24;
/** Reference resolution for comparable $/s of token-billed models. */
export const VIDEO_TOKEN_REFERENCE_RESOLUTION: ResolutionLabel = "720p";

/**
 * Billed video tokens for one clip: (w·h / 1024) × frames, frames = 24·s + 1.
 * Verified against real provider bills (Seedance 2.0 Fast 720p:
 * 4s → 87,300 tokens; 8s → 173,700 tokens; Seedance v1.0 Pro Fast 480p:
 * 2s → 19,845 tokens).
 */
export function videoTokensForClip(
	resolution: ResolutionLabel,
	durationSeconds: number,
): number {
	const frames = VIDEO_TOKEN_FPS * durationSeconds + 1;
	return (VIDEO_TOKEN_PIXELS_BY_RESOLUTION[resolution] / 1024) * frames;
}

/** Steady-state video tokens per second (ignores the +1 frame). */
export function videoTokensPerSecond(resolution: ResolutionLabel): number {
	return (
		(VIDEO_TOKEN_PIXELS_BY_RESOLUTION[resolution] / 1024) * VIDEO_TOKEN_FPS
	);
}

function range(from: number, to: number): number[] {
	const out: number[] = [];
	for (let n = from; n <= to; n += 1) out.push(n);
	return out;
}

export const MODEL_CAPABILITY_PROFILES: Record<
	VideoModelId,
	ModelCapabilityProfile
> = {
	"google/veo-3.1-lite": {
		id: "google/veo-3.1-lite",
		displayName: "Veo 3.1 Lite",
		description:
			"Faster/cheaper Veo 3.1 variant for draft shorts (text-to-video only).",
		family: "google",
		requiresFirstFrame: false,
		supportsTextToVideo: true,
		// Vercel AI Gateway docs: "Veo 3.1 Lite supports text-to-video only."
		supportsFirstFrame: false,
		supportsLastFrame: false,
		supportsInputReferences: false,
		maxInputReferences: 0,
		aspectRatios: ["16:9", "9:16"],
		resolutions: ["720p", "1080p"],
		supportedDurations: [4, 6, 8],
		supportsAudio: true,
		supportsSeed: true,
		supportsNegativePrompt: true,
		passthroughParams: ["personGeneration", "negativePrompt", "enhancePrompt"],
		// Google caps Veo 3 / 3.1 (incl. Lite) text input at 1,024 TOKENS, not
		// chars (Gemini API Veo model card: https://ai.google.dev/gemini-api/docs/veo).
		// English is ~4 chars/token, but transliterated Sanskrit / IAST
		// tokenizes at ~2–3 chars/token, so 2,000 chars stays safely under the cap.
		maxPromptChars: 2000,
		pricingNotes:
			"$0.03/s silent · $0.05/s with audio at 720p · $0.05 / $0.08 at 1080p.",
		fallbackEstimateUsdPerSecond: 0.03,
		fallbackEstimateUsdPerSecondWithAudio: 0.05,
		usdPerSecondByResolution: { "720p": 0.03, "1080p": 0.05 },
		usdPerSecondByResolutionWithAudio: { "720p": 0.05, "1080p": 0.08 },
	},
	"bytedance/seedance-2.0-fast": {
		id: "bytedance/seedance-2.0-fast",
		displayName: "Seedance 2.0 Fast",
		description:
			"ByteDance Seedance 2.0 Fast — cheaper/faster Seedance for drafts.",
		family: "bytedance",
		requiresFirstFrame: false,
		supportsTextToVideo: true,
		supportsFirstFrame: true,
		supportsLastFrame: true,
		supportsInputReferences: true,
		maxInputReferences: 4,
		aspectRatios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9", "9:21"],
		resolutions: ["480p", "720p"],
		supportedDurations: range(4, 15),
		supportsAudio: true,
		supportsSeed: true,
		supportsNegativePrompt: false,
		passthroughParams: ["watermark"],
		// BytePlus ModelArk (Seedance upstream) documents no hard prompt cap for
		// video (checked 2026-11). 4,000 chars (~600–700 English words) is our
		// own conservative ceiling; prompt guides note long prompts dilute detail.
		// https://docs.byteplus.com/en/docs/ModelArk/1520757
		maxPromptChars: 4000,
		pricingNotes:
			"Token-based: ~$0.054/s at 480p · ~$0.121/s at 720p ($5.6 / 1M video tokens).",
		fallbackEstimateUsdPerSecond: 0.12096,
		videoTokenUsdPerMillion: { "480p": 5.6, "720p": 5.6 },
	},
	"bytedance/seedance-2.0": {
		id: "bytedance/seedance-2.0",
		displayName: "Seedance 2.0",
		description:
			"ByteDance Seedance 2.0 — character consistency and multi-reference guidance.",
		family: "bytedance",
		requiresFirstFrame: false,
		supportsTextToVideo: true,
		supportsFirstFrame: true,
		supportsLastFrame: true,
		supportsInputReferences: true,
		maxInputReferences: 4,
		aspectRatios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9", "9:21"],
		resolutions: ["480p", "720p", "1080p", "4K"],
		supportedDurations: range(4, 15),
		supportsAudio: true,
		supportsSeed: true,
		supportsNegativePrompt: false,
		passthroughParams: ["watermark"],
		// BytePlus ModelArk (Seedance upstream) documents no hard prompt cap for
		// video (checked 2026-11). 4,000 chars (~600–700 English words) is our
		// own conservative ceiling; prompt guides note long prompts dilute detail.
		// https://docs.byteplus.com/en/docs/ModelArk/1520757
		maxPromptChars: 4000,
		pricingNotes:
			"Token-based: ~$0.068/s 480p · ~$0.151/s 720p · ~$0.374/s 1080p · ~$0.778/s 4K.",
		fallbackEstimateUsdPerSecond: 0.1512,
		videoTokenUsdPerMillion: {
			"480p": 7,
			"720p": 7,
			"1080p": 7.7,
			"4K": 4,
		},
	},
	"bytedance/seedance-2.6": {
		id: "bytedance/seedance-2.6",
		displayName: "Seedance 2.6",
		description:
			"ByteDance Seedance 2.6 — successor to 2.5; 4–30s at 720p/1080p/4K with first/last frames and multimodal references.",
		family: "bytedance",
		requiresFirstFrame: false,
		supportsTextToVideo: true,
		supportsFirstFrame: true,
		supportsLastFrame: true,
		supportsInputReferences: true,
		// The Gateway accepts up to 30 images; 9 keeps requests (and the UI)
		// manageable, same as Seedance 2.5.
		maxInputReferences: 9,
		aspectRatios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
		resolutions: ["720p", "1080p", "4K"],
		supportedDurations: range(4, 30),
		supportsAudio: true,
		supportsSeed: true,
		supportsNegativePrompt: false,
		passthroughParams: ["watermark"],
		// BytePlus ModelArk documents no hard prompt cap; same 4,000-char
		// ceiling as the other Seedance models.
		maxPromptChars: 4000,
		pricingNotes:
			"Token-based: ~$0.253/s 720p · ~$0.622/s 1080p · ~$1.01/s 4K ($11.7 / $12.8 / $5.2 per 1M video tokens).",
		fallbackEstimateUsdPerSecond: 0.25272,
		videoTokenUsdPerMillion: { "720p": 11.7, "1080p": 12.8, "4K": 5.2 },
	},
	"bytedance/seedance-2.5": {
		id: "bytedance/seedance-2.5",
		displayName: "Seedance 2.5",
		description:
			"ByteDance Seedance 2.5 — long-form storytelling (up to 30s), first/last-frame control, and multimodal references.",
		family: "bytedance",
		requiresFirstFrame: false,
		supportsTextToVideo: true,
		supportsFirstFrame: true,
		supportsLastFrame: true,
		supportsInputReferences: true,
		maxInputReferences: 9,
		aspectRatios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
		resolutions: ["480p", "720p", "1080p"],
		supportedDurations: range(4, 30),
		supportsAudio: true,
		supportsSeed: true,
		supportsNegativePrompt: false,
		passthroughParams: ["watermark"],
		// BytePlus ModelArk (Seedance upstream) documents no hard prompt cap for
		// video (checked 2026-11). 4,000 chars (~600–700 English words) is our
		// own conservative ceiling; prompt guides note long prompts dilute detail.
		// https://docs.byteplus.com/en/docs/ModelArk/1520757
		maxPromptChars: 4000,
		pricingNotes:
			"Token-based: ~$0.104/s 480p · ~$0.231/s 720p · ~$0.569/s 1080p ($10.7 / $11.7 per 1M video tokens).",
		fallbackEstimateUsdPerSecond: 0.2311,
		videoTokenUsdPerMillion: { "480p": 10.7, "720p": 10.7, "1080p": 11.7 },
	},
	"kwaivgi/kling-v3.0-std": {
		id: "kwaivgi/kling-v3.0-std",
		displayName: "Kling v3.0 Std",
		description: "Kuaishou Kling v3.0 standard — 720p with optional audio.",
		family: "kling",
		requiresFirstFrame: false,
		supportsTextToVideo: true,
		supportsFirstFrame: true,
		supportsLastFrame: true,
		supportsInputReferences: false,
		maxInputReferences: 0,
		aspectRatios: ["16:9", "9:16", "1:1"],
		resolutions: ["720p"],
		supportedDurations: range(3, 15),
		supportsAudio: true,
		supportsSeed: false,
		supportsNegativePrompt: true,
		passthroughParams: ["negativePrompt", "cfgScale"],
		// Kling official API docs: prompt max length 2,500 characters.
		// https://kling.ai/document-api/api/video/3-0-omni/text-to-video
		maxPromptChars: 2500,
		pricingNotes: "$0.168/s silent · $0.252/s with audio.",
		fallbackEstimateUsdPerSecond: 0.168,
		fallbackEstimateUsdPerSecondWithAudio: 0.252,
	},
	"kwaivgi/kling-v3.0-pro": {
		id: "kwaivgi/kling-v3.0-pro",
		displayName: "Kling v3.0 Pro",
		description:
			"Kuaishou Kling v3.0 Pro — higher-quality 720p video with optional audio.",
		family: "kling",
		requiresFirstFrame: false,
		supportsTextToVideo: true,
		supportsFirstFrame: true,
		supportsLastFrame: true,
		supportsInputReferences: false,
		maxInputReferences: 0,
		aspectRatios: ["16:9", "9:16", "1:1"],
		resolutions: ["720p"],
		supportedDurations: range(3, 15),
		supportsAudio: true,
		supportsSeed: false,
		supportsNegativePrompt: true,
		passthroughParams: ["negativePrompt", "cfgScale"],
		// Kling official API docs: prompt max length 2,500 characters.
		// https://kling.ai/document-api/api/video/3-0-omni/text-to-video
		maxPromptChars: 2500,
		pricingNotes: "$0.224/s silent · $0.336/s with audio.",
		fallbackEstimateUsdPerSecond: 0.224,
		fallbackEstimateUsdPerSecondWithAudio: 0.336,
	},
	"alibaba/wan-2.6": {
		id: "alibaba/wan-2.6",
		displayName: "Wan 2.6",
		description:
			"Alibaba Wan 2.6 — text-to-video, first-frame image-to-video, or character references (routed to the matching Wan 2.6 model).",
		family: "alibaba",
		requiresFirstFrame: false,
		supportsTextToVideo: true,
		supportsFirstFrame: true,
		// Gateway docs: Wan 2.6 does not support first-last-frame interpolation.
		supportsLastFrame: false,
		// Reference-to-video (wan-v2.6-r2v): up to 5 reference images.
		supportsInputReferences: true,
		maxInputReferences: 5,
		aspectRatios: ["16:9", "9:16"],
		resolutions: ["720p", "1080p"],
		supportedDurations: [5, 10],
		supportsAudio: true,
		supportsSeed: true,
		supportsNegativePrompt: true,
		passthroughParams: ["negativePrompt", "promptExtend", "audio"],
		// Alibaba Cloud Model Studio: wan2.6 series prompts up to 1,500 chars
		// (longer text is auto-truncated); the Gateway lists the same cap.
		// https://www.alibabacloud.com/help/en/model-studio/text-to-video-api-reference
		maxPromptChars: 1500,
		pricingNotes: "$0.10/s 720p · $0.15/s 1080p (flat, audio included).",
		fallbackEstimateUsdPerSecond: 0.1,
		fallbackEstimateUsdPerSecondWithAudio: 0.1,
		usdPerSecondByResolution: { "720p": 0.1, "1080p": 0.15 },
	},
	"alibaba/happywan": {
		id: "alibaba/happywan",
		displayName: "HappyWan",
		description:
			"Alibaba HappyWan — all-in-one video model; 2–45s clips with native audio, first/last frames and references. Tops Seedance 2.5 on Artificial Analysis at ~⅓ the price.",
		family: "alibaba",
		requiresFirstFrame: false,
		supportsTextToVideo: true,
		supportsFirstFrame: true,
		supportsLastFrame: true,
		supportsInputReferences: true,
		// The Gateway accepts up to 50 images; stay conservative.
		maxInputReferences: 9,
		aspectRatios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
		resolutions: ["480p", "720p", "1080p"],
		supportedDurations: range(2, 45),
		supportsAudio: true,
		supportsSeed: true,
		supportsNegativePrompt: false,
		passthroughParams: [],
		// The Gateway caps HappyWan prompts at 25,000 chars; 5,000 is our own
		// ceiling, matching the Wan 2.7 Model Studio limit.
		maxPromptChars: 5000,
		pricingNotes: "$0.05/s 480p · $0.10/s 720p · $0.20/s 1080p (flat, audio included).",
		fallbackEstimateUsdPerSecond: 0.1,
		fallbackEstimateUsdPerSecondWithAudio: 0.1,
		usdPerSecondByResolution: { "480p": 0.05, "720p": 0.1, "1080p": 0.2 },
	},
	"alibaba/wan-2.7": {
		id: "alibaba/wan-2.7",
		displayName: "Wan 2.7",
		description:
			"Alibaba Wan 2.7 — text-to-video or reference-guided video with native audio.",
		family: "alibaba",
		requiresFirstFrame: false,
		supportsTextToVideo: true,
		// The Gateway only serves Wan 2.7 as text-to-video and
		// reference-to-video (no image-to-video / frame variant).
		supportsFirstFrame: false,
		supportsLastFrame: false,
		supportsInputReferences: true,
		maxInputReferences: 4,
		aspectRatios: ["16:9", "9:16", "1:1", "4:3", "3:4"],
		resolutions: ["720p", "1080p"],
		supportedDurations: range(2, 10),
		supportsAudio: true,
		// Wan 2.7 always generates audio; the audio flag is ignored upstream.
		audioAlwaysOn: true,
		supportsSeed: true,
		supportsNegativePrompt: true,
		passthroughParams: ["negativePrompt", "promptExtend"],
		// Alibaba Cloud Model Studio: wan2.7 prompts up to 5,000 chars
		// (longer text is auto-truncated); the Gateway lists the same cap.
		// https://www.alibabacloud.com/help/en/model-studio/text-to-video-api-reference
		maxPromptChars: 5000,
		pricingNotes: "$0.10/s 720p · $0.15/s 1080p (flat, audio included).",
		fallbackEstimateUsdPerSecond: 0.1,
		fallbackEstimateUsdPerSecondWithAudio: 0.1,
		usdPerSecondByResolution: { "720p": 0.1, "1080p": 0.15 },
	},
	"minimax/hailuo-3-max": {
		id: "minimax/hailuo-3-max",
		displayName: "Hailuo 3 Max",
		description:
			"MiniMax H3 Max — fast text/image-to-video at 480p or 768p (the 720p option renders at 768p).",
		family: "minimax",
		requiresFirstFrame: false,
		supportsTextToVideo: true,
		supportsFirstFrame: true,
		supportsLastFrame: true,
		// Gateway docs: H3 Max does not support references (ignored with a warning).
		supportsInputReferences: false,
		maxInputReferences: 0,
		aspectRatios: ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
		resolutions: ["480p", "720p"],
		supportedDurations: range(5, 15),
		supportsAudio: false,
		supportsSeed: false,
		supportsNegativePrompt: false,
		passthroughParams: [],
		// MiniMax API reference: prompt ≤ 7,000 characters.
		// https://platform.minimax.io/docs/guides/video-generation.md
		maxPromptChars: 7000,
		pricingNotes: "$0.05/s 480p · $0.08/s 768p.",
		fallbackEstimateUsdPerSecond: 0.08,
		usdPerSecondByResolution: { "480p": 0.05, "720p": 0.08 },
	},
};

export const GPT_IMAGE_ESTIMATES_USD: Record<
	ImageSize,
	Record<Exclude<ImageQuality, "auto">, number>
> = {
	"1024x1536": { low: 0.005, medium: 0.041, high: 0.165 },
	"1024x1024": { low: 0.006, medium: 0.053, high: 0.211 },
	"1536x1024": { low: 0.006, medium: 0.053, high: 0.211 },
};

export function isVideoModelId(value: string): value is VideoModelId {
	return (VIDEO_MODEL_IDS as readonly string[]).includes(value);
}

/**
 * Audio flag that actually applies to a generation: forced on for
 * audio-always-on models, otherwise whatever was requested.
 */
export function effectiveGenerateAudio(
	modelId: string,
	requested: boolean | undefined,
): boolean {
	if (isVideoModelId(modelId) && MODEL_CAPABILITY_PROFILES[modelId].audioAlwaysOn) {
		return true;
	}
	return Boolean(requested);
}

export function familyForVideoModel(modelId: VideoModelId): VideoModelFamily {
	return MODEL_CAPABILITY_PROFILES[modelId].family;
}

// ── Live Gateway pricing ────────────────────────────────────────────────

/** A numeric value the Gateway may send as a string ("0.05") or a number. */
export function toFiniteNumber(value: unknown): number | undefined {
	const parsed =
		typeof value === "number"
			? value
			: typeof value === "string" && value.trim() !== ""
				? Number(value)
				: Number.NaN;
	return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * `pricing` block of a video model in GET https://ai-gateway.vercel.sh/v1/models.
 * Prices arrive as numeric strings.
 */
export type GatewayVideoPricing = {
	video_duration_pricing?: Array<{
		resolution?: string;
		audio?: boolean;
		mode?: string;
		voice_control?: boolean;
		cost_per_second?: string | number;
	}>;
	video_token_pricing?: {
		tiers?: Array<{
			resolution?: string;
			no_video_input?: { cost_per_million_tokens?: string | number };
			with_video_input?: { cost_per_million_tokens?: string | number };
		}>;
	};
};

/** `catalogCache.key` for live Gateway video pricing (older caches are ignored). */
export const VIDEO_CATALOG_CACHE_KEY = "gateway_video_pricing";

/** Live pricing for one app-level model, as cached by `refreshModelCatalog`. */
export type CachedVideoModelPricing = {
	id: VideoModelId;
	/** Gateway model the pricing was read from. */
	gatewayModelId: string;
	/** Kling Std / Pro share one Gateway model; rows are filtered by mode. */
	mode?: string;
	pricing: GatewayVideoPricing;
};

const REFERENCE_PRICE_RESOLUTIONS = ["720p", "768p"];

function durationRows(pricing: GatewayVideoPricing, mode?: string) {
	return (pricing.video_duration_pricing ?? []).flatMap((row) => {
		if (row.voice_control) return [];
		if (mode && row.mode && row.mode !== mode) return [];
		const cost = toFiniteNumber(row.cost_per_second);
		return cost != null && cost > 0 ? [{ ...row, cost }] : [];
	});
}

/**
 * Comparable USD/second from live Gateway pricing: the 720p (or 768p) silent
 * duration rate, else a resolution-less rate, else the cheapest row. Token-
 * billed models (Seedance) convert the 720p token rate into $/s.
 */
export function estimateUsdPerSecondFromGatewayPricing(
	pricing: GatewayVideoPricing | null | undefined,
	options: { mode?: string } = {},
): number | null {
	if (!pricing) {
		return null;
	}
	const rows = durationRows(pricing, options.mode);
	if (rows.length > 0) {
		const at = (resolution: string | undefined) =>
			rows.filter((row) => row.resolution === resolution);
		const silentFirst = (candidates: typeof rows) =>
			candidates.find((row) => row.audio === false) ??
			candidates.find((row) => row.audio == null) ??
			candidates[0];
		for (const resolution of REFERENCE_PRICE_RESOLUTIONS) {
			const match = silentFirst(at(resolution));
			if (match) return match.cost;
		}
		const unscoped = silentFirst(at(undefined));
		if (unscoped) return unscoped.cost;
		return Math.min(...rows.map((row) => row.cost));
	}

	const tiers = pricing.video_token_pricing?.tiers ?? [];
	const tier =
		tiers.find((candidate) => candidate.resolution === "720p") ?? tiers[0];
	const perMillion = toFiniteNumber(
		tier?.no_video_input?.cost_per_million_tokens,
	);
	if (perMillion != null && perMillion > 0) {
		return (
			(perMillion / 1_000_000) *
			videoTokensPerSecond(VIDEO_TOKEN_REFERENCE_RESOLUTION)
		);
	}
	return null;
}

/**
 * Comparable with-audio USD/second from live Gateway pricing, matched to the
 * same reference resolution (720p / 768p) as `estimateUsdPerSecondFromGatewayPricing`.
 */
export function estimateAudioUsdPerSecondFromGatewayPricing(
	pricing: GatewayVideoPricing | null | undefined,
	options: { mode?: string } = {},
): number | null {
	if (!pricing) {
		return null;
	}
	const rows = durationRows(pricing, options.mode);
	if (rows.length === 0) {
		return null;
	}
	const at = (resolution: string | undefined) =>
		rows.filter((row) => row.resolution === resolution);
	const audioRow = (candidates: typeof rows) =>
		candidates.find((row) => row.audio === true);
	for (const resolution of REFERENCE_PRICE_RESOLUTIONS) {
		const match = audioRow(at(resolution));
		if (match) return match.cost;
	}
	return audioRow(at(undefined))?.cost ?? null;
}

function formatUsd(value: number) {
	return `$${value.toFixed(3).replace(/0+$/, "").replace(/\.$/, "")}`;
}

/** Short human-readable summary of live Gateway pricing for the picker. */
export function formatGatewayVideoPricing(
	pricing: GatewayVideoPricing | null | undefined,
	options: { mode?: string } = {},
): string | null {
	if (!pricing) {
		return null;
	}
	const rows = durationRows(pricing, options.mode);
	if (rows.length > 0) {
		const parts = rows
			.filter((row) => row.resolution || rows.every((r) => !r.resolution))
			.map(
				(row) =>
					`${formatUsd(row.cost)}/s${row.resolution ? ` ${row.resolution}` : ""}${row.audio === true ? " with audio" : row.audio === false && rows.some((r) => r.audio === true) ? " silent" : ""}`,
			);
		return parts.length > 0 ? parts.join(" · ") : null;
	}
	const tiers = (pricing.video_token_pricing?.tiers ?? []).flatMap((tier) => {
		const perMillion = toFiniteNumber(
			tier.no_video_input?.cost_per_million_tokens,
		);
		return perMillion != null
			? [`$${perMillion} / 1M tokens${tier.resolution ? ` ${tier.resolution}` : ""}`]
			: [];
	});
	return tiers.length > 0 ? `Token-based: ${tiers.join(" · ")}` : null;
}

export type LivePricingByModelId = Partial<
	Record<string, CachedVideoModelPricing | null | undefined>
>;

export function resolveVideoModelSortPrice(
	modelId: VideoModelId,
	live?: CachedVideoModelPricing | null,
): number {
	return (
		estimateUsdPerSecondFromGatewayPricing(live?.pricing, {
			mode: live?.mode,
		}) ??
		MODEL_CAPABILITY_PROFILES[modelId].fallbackEstimateUsdPerSecond ??
		Number.POSITIVE_INFINITY
	);
}

/** With-audio $/s at the reference resolution, from live pricing or profile fallback. */
export function resolveVideoModelAudioPrice(
	modelId: VideoModelId,
	live?: CachedVideoModelPricing | null,
): number | undefined {
	return (
		estimateAudioUsdPerSecondFromGatewayPricing(live?.pricing, {
			mode: live?.mode,
		}) ?? MODEL_CAPABILITY_PROFILES[modelId].fallbackEstimateUsdPerSecondWithAudio
	);
}

/** Sort cheapest $/s first using live Gateway pricing when provided; else profile fallbacks. */
export function sortVideoModelsByPrice(
	modelIds: readonly VideoModelId[] = VIDEO_MODEL_IDS,
	pricingByModelId?: LivePricingByModelId,
): VideoModelId[] {
	return [...modelIds].sort((a, b) => {
		const priceA = resolveVideoModelSortPrice(a, pricingByModelId?.[a]);
		const priceB = resolveVideoModelSortPrice(b, pricingByModelId?.[b]);
		if (priceA !== priceB) {
			return priceA - priceB;
		}
		return MODEL_CAPABILITY_PROFILES[a].displayName.localeCompare(
			MODEL_CAPABILITY_PROFILES[b].displayName,
		);
	});
}

/** Group models by family; within each family sort cheapest-first. Families ordered by cheapest member. */
export function groupVideoModelsByFamily(
	modelIds: readonly VideoModelId[] = VIDEO_MODEL_IDS,
	pricingByModelId?: LivePricingByModelId,
): Array<{ family: VideoModelFamily; label: string; modelIds: VideoModelId[] }> {
	const byFamily = new Map<VideoModelFamily, VideoModelId[]>();
	for (const id of modelIds) {
		const family = familyForVideoModel(id);
		const list = byFamily.get(family) ?? [];
		list.push(id);
		byFamily.set(family, list);
	}

	const groups = [...byFamily.entries()].map(([family, ids]) => {
		const sorted = sortVideoModelsByPrice(ids, pricingByModelId);
		const cheapest = resolveVideoModelSortPrice(
			sorted[0]!,
			pricingByModelId?.[sorted[0]!],
		);
		return {
			family,
			label: VIDEO_MODEL_FAMILY_META[family].label,
			modelIds: sorted,
			cheapest,
			order: VIDEO_MODEL_FAMILY_META[family].order,
		};
	});

	groups.sort((a, b) => {
		if (a.cheapest !== b.cheapest) return a.cheapest - b.cheapest;
		return a.order - b.order;
	});

	return groups.map(({ family, label, modelIds: ids }) => ({
		family,
		label,
		modelIds: ids,
	}));
}
