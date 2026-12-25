/**
 * Vercel AI Gateway model IDs — the single source of truth.
 *
 * Every `"…" as const` string in this file is an exact Vercel AI Gateway
 * model ID (listed at https://ai-gateway.vercel.sh/v1/models) and is passed
 * verbatim to `gateway(…)` / `gateway.videoModel(…)`.
 *
 * The app-level model IDs stored in the database and shown in the UI live in
 * `modelCatalog.ts` (`VIDEO_MODEL_IDS`) and `audioCatalog.ts`; the video
 * adapter (`videoAdapters.ts`) maps each of them onto one of the Gateway IDs
 * below. Models still served through OpenRouter instead of the Gateway
 * (Lyria music; Gemini Omni video, which the Gateway only offers as a
 * language model) are NOT listed here.
 */

// ── Language models ──────────────────────────────────────────────────────

// export const PLANNER_MODEL_ID = "openai/gpt-5.6-sol" as const;
// export const PLANNER_MODEL_ID = "anthropic/claude-fable-5" as const;
// export const PLANNER_MODEL_ID = "anthropic/claude-opus-5.5" as const;
/**
 * Script-writing model: Shloka plans (reference image prompt + video scenes),
 * plan revisions and audio song scripts.
 */
export const PLANNER_MODEL_ID = "google/gemini-4-neon" as const;

/** Fast, no-reasoning model used to summarize a run into a short title. */
export const TITLE_MODEL_ID = "openai/gpt-6-luna" as const;

/** Compresses over-limit provider video prompts (same model as titles). */
export const VIDEO_PROMPT_SUMMARIZER_MODEL_ID = "openai/gpt-6-luna" as const;

// ── Video models ─────────────────────────────────────────────────────────

export const HAPPYWAN_GATEWAY_ID = "alibaba/happywan" as const;

/** Wan 2.6 is split by mode on the Gateway: text / first-frame / references. */
export const WAN_2_6_T2V_GATEWAY_ID = "alibaba/wan-v2.6-t2v" as const;
export const WAN_2_6_I2V_GATEWAY_ID = "alibaba/wan-v2.6-i2v" as const;
export const WAN_2_6_R2V_GATEWAY_ID = "alibaba/wan-v2.6-r2v" as const;

/** Wan 2.7 on the Gateway: text-to-video and reference-to-video only. */
export const WAN_2_7_T2V_GATEWAY_ID = "alibaba/wan-v2.7-t2v" as const;
export const WAN_2_7_R2V_GATEWAY_ID = "alibaba/wan-v2.7-r2v" as const;

export const SEEDANCE_2_6_GATEWAY_ID = "bytedance/seedance-2.6" as const;
export const SEEDANCE_2_5_GATEWAY_ID = "bytedance/seedance-2.5" as const;
export const SEEDANCE_2_0_GATEWAY_ID = "bytedance/seedance-2.0" as const;
export const SEEDANCE_2_0_FAST_GATEWAY_ID =
	"bytedance/seedance-2.0-fast" as const;

/** Veo 3.1 Lite (text-to-video only on the Gateway). */
export const VEO_3_1_LITE_GATEWAY_ID =
	"google/veo-3.1-lite-generate-001" as const;

/**
 * Kling v3.0 is split by mode on the Gateway (text vs. image-to-video);
 * Std / Pro is chosen with `providerOptions.klingai.mode`.
 */
export const KLING_3_0_T2V_GATEWAY_ID = "klingai/kling-v3.0-t2v" as const;
export const KLING_3_0_I2V_GATEWAY_ID = "klingai/kling-v3.0-i2v" as const;

export const MINIMAX_H3_MAX_GATEWAY_ID = "minimax/minimax-h3-max" as const;

export const GATEWAY_VIDEO_MODEL_IDS = [
	HAPPYWAN_GATEWAY_ID,
	WAN_2_6_T2V_GATEWAY_ID,
	WAN_2_6_I2V_GATEWAY_ID,
	WAN_2_6_R2V_GATEWAY_ID,
	WAN_2_7_T2V_GATEWAY_ID,
	WAN_2_7_R2V_GATEWAY_ID,
	SEEDANCE_2_6_GATEWAY_ID,
	SEEDANCE_2_5_GATEWAY_ID,
	SEEDANCE_2_0_GATEWAY_ID,
	SEEDANCE_2_0_FAST_GATEWAY_ID,
	VEO_3_1_LITE_GATEWAY_ID,
	KLING_3_0_T2V_GATEWAY_ID,
	KLING_3_0_I2V_GATEWAY_ID,
	MINIMAX_H3_MAX_GATEWAY_ID,
] as const;

export type GatewayVideoModelId = (typeof GATEWAY_VIDEO_MODEL_IDS)[number];
