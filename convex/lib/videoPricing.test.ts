import { describe, expect, it } from "vitest";
import {
	type CachedVideoModelPricing,
	estimateUsdPerSecondFromGatewayPricing,
	formatGatewayVideoPricing,
	type GatewayVideoPricing,
	resolveVideoModelSortPrice,
	sortVideoModelsByPrice,
	toFiniteNumber,
	VIDEO_MODEL_IDS,
	videoTokensForClip,
} from "./modelCatalog";
import {
	defaultVideoParams,
	planConfigDiverges,
	validateVideoParams,
} from "./schemas";
import {
	adaptVideoRequest,
	estimateVideoCostUsd,
	gatewayResolutionFor,
	resolveVideoRoute,
} from "./videoAdapters";

const baseParams = {
	aspectRatio: "9:16",
	generateAudio: false,
	resolution: "720p",
	prompt: "test",
};

// Live `pricing` blocks copied from GET https://ai-gateway.vercel.sh/v1/models.
const HAPPYWAN_PRICING: GatewayVideoPricing = {
	video_duration_pricing: [
		{ resolution: "480p", cost_per_second: "0.05" },
		{ resolution: "720p", cost_per_second: "0.1" },
		{ resolution: "1080p", cost_per_second: "0.2" },
		{ cost_per_second: "0.2" },
	],
};
const KLING_PRICING: GatewayVideoPricing = {
	video_duration_pricing: [
		{ audio: false, mode: "std", cost_per_second: "0.168" },
		{ audio: true, mode: "std", cost_per_second: "0.252" },
		{ audio: true, mode: "std", voice_control: true, cost_per_second: "0.308" },
		{ audio: false, mode: "pro", cost_per_second: "0.224" },
		{ audio: true, mode: "pro", cost_per_second: "0.336" },
		{ audio: true, mode: "pro", voice_control: true, cost_per_second: "0.392" },
	],
};
const VEO_LITE_PRICING: GatewayVideoPricing = {
	video_duration_pricing: [
		{ resolution: "720p", audio: false, cost_per_second: "0.03" },
		{ resolution: "720p", audio: true, cost_per_second: "0.05" },
		{ resolution: "1080p", audio: false, cost_per_second: "0.05" },
		{ resolution: "1080p", audio: true, cost_per_second: "0.08" },
	],
};
const MINIMAX_PRICING: GatewayVideoPricing = {
	video_duration_pricing: [
		{ resolution: "480p", cost_per_second: "0.05" },
		{ resolution: "768p", cost_per_second: "0.08" },
		{ cost_per_second: "0.08" },
	],
};
const SEEDANCE_25_PRICING: GatewayVideoPricing = {
	video_token_pricing: {
		tiers: [
			{
				resolution: "480p",
				no_video_input: { cost_per_million_tokens: "10.7" },
				with_video_input: { cost_per_million_tokens: "6.4" },
			},
			{
				resolution: "720p",
				no_video_input: { cost_per_million_tokens: "10.7" },
				with_video_input: { cost_per_million_tokens: "6.4" },
			},
		],
	},
};

describe("token-billed (Seedance) video pricing", () => {
	it("matches real provider token counts", () => {
		// Seedance 2.0 Fast 720p bills (pre-migration) and a live Gateway bill
		// for Seedance v1.0 Pro Fast 480p 2s (864×480 → 19,845 tokens).
		expect(videoTokensForClip("720p", 4)).toBe(87_300);
		expect(videoTokensForClip("720p", 8)).toBe(173_700);
		expect(videoTokensForClip("480p", 2)).toBe(19_845);
	});

	it("prices Seedance 2.0 Fast at the Gateway token rate", () => {
		const cost = (durationSeconds: number) =>
			estimateVideoCostUsd({
				...baseParams,
				modelId: "bytedance/seedance-2.0-fast",
				durationSeconds,
			});
		expect(cost(4)).toBeCloseTo(87_300 * 5.6e-6, 6);
		expect(cost(8)).toBeCloseTo(173_700 * 5.6e-6, 6);
	});

	it("prices by resolution, including the 1080p token rate", () => {
		const cost = (resolution: string) =>
			estimateVideoCostUsd({
				...baseParams,
				modelId: "bytedance/seedance-2.0",
				resolution,
				durationSeconds: 10,
			});
		expect(cost("480p")).toBeCloseTo((864 * 480 * 241 * 7) / 1024 / 1e6, 6);
		expect(cost("720p")).toBeCloseTo((1280 * 720 * 241 * 7) / 1024 / 1e6, 6);
		expect(cost("1080p")).toBeCloseTo(
			(1920 * 1080 * 241 * 7.7) / 1024 / 1e6,
			6,
		);
	});

	it("derives a 720p $/s from live Gateway token pricing", () => {
		expect(estimateUsdPerSecondFromGatewayPricing(SEEDANCE_25_PRICING)).toBeCloseTo(
			10.7e-6 * 21_600,
			6,
		);
		expect(resolveVideoModelSortPrice("bytedance/seedance-2.0")).toBeCloseTo(
			0.1512,
			4,
		);
	});
});

describe("live Gateway duration pricing", () => {
	it("coerces numeric strings and rejects junk", () => {
		expect(toFiniteNumber("0.00879")).toBeCloseTo(0.00879, 8);
		expect(toFiniteNumber(0.4)).toBe(0.4);
		expect(toFiniteNumber("")).toBeUndefined();
		expect(toFiniteNumber("abc")).toBeUndefined();
		expect(toFiniteNumber(null)).toBeUndefined();
	});

	it("uses the 720p silent rate (or 768p for MiniMax)", () => {
		expect(estimateUsdPerSecondFromGatewayPricing(HAPPYWAN_PRICING)).toBe(0.1);
		expect(estimateUsdPerSecondFromGatewayPricing(VEO_LITE_PRICING)).toBe(0.03);
		expect(estimateUsdPerSecondFromGatewayPricing(MINIMAX_PRICING)).toBe(0.08);
	});

	it("filters Kling rows by Std / Pro mode and skips voice control", () => {
		expect(
			estimateUsdPerSecondFromGatewayPricing(KLING_PRICING, { mode: "std" }),
		).toBe(0.168);
		expect(
			estimateUsdPerSecondFromGatewayPricing(KLING_PRICING, { mode: "pro" }),
		).toBe(0.224);
		expect(formatGatewayVideoPricing(KLING_PRICING, { mode: "pro" })).toBe(
			"$0.224/s silent · $0.336/s with audio",
		);
	});

	it("summarises resolution tiers for the picker", () => {
		expect(formatGatewayVideoPricing(HAPPYWAN_PRICING)).toBe(
			"$0.05/s 480p · $0.1/s 720p · $0.2/s 1080p",
		);
		expect(formatGatewayVideoPricing(SEEDANCE_25_PRICING)).toBe(
			"Token-based: $10.7 / 1M tokens 480p · $10.7 / 1M tokens 720p",
		);
		expect(formatGatewayVideoPricing(undefined)).toBeNull();
	});

	it("sorts with live pricing and falls back to profile estimates", () => {
		const live: Partial<Record<string, CachedVideoModelPricing>> = {
			"alibaba/happywan": {
				id: "alibaba/happywan",
				gatewayModelId: "alibaba/happywan",
				pricing: { video_duration_pricing: [{ resolution: "720p", cost_per_second: "0.001" }] },
			},
		};
		expect(sortVideoModelsByPrice(VIDEO_MODEL_IDS, live)[0]).toBe(
			"alibaba/happywan",
		);
	});
});

describe("Gateway model routing", () => {
	const route = (
		modelId: Parameters<typeof resolveVideoRoute>[0],
		hasFirstFrame = false,
		hasReferences = false,
	) => resolveVideoRoute(modelId, { hasFirstFrame, hasReferences }).providerModelId;

	it("maps 1:1 and renamed models", () => {
		expect(route("alibaba/happywan")).toBe("alibaba/happywan");
		expect(route("bytedance/seedance-2.6")).toBe("bytedance/seedance-2.6");
		expect(route("bytedance/seedance-2.0-fast")).toBe(
			"bytedance/seedance-2.0-fast",
		);
		expect(route("google/veo-3.1-lite")).toBe("google/veo-3.1-lite-generate-001");
		expect(route("minimax/hailuo-3-max")).toBe("minimax/minimax-h3-max");
	});

	it("splits Wan and Kling by mode", () => {
		expect(route("alibaba/wan-2.6")).toBe("alibaba/wan-v2.6-t2v");
		expect(route("alibaba/wan-2.6", true)).toBe("alibaba/wan-v2.6-i2v");
		expect(route("alibaba/wan-2.6", false, true)).toBe("alibaba/wan-v2.6-r2v");
		expect(route("alibaba/wan-2.7")).toBe("alibaba/wan-v2.7-t2v");
		expect(route("alibaba/wan-2.7", false, true)).toBe("alibaba/wan-v2.7-r2v");
		expect(route("kwaivgi/kling-v3.0-std")).toBe("klingai/kling-v3.0-t2v");
		expect(route("kwaivgi/kling-v3.0-pro", true)).toBe("klingai/kling-v3.0-i2v");
	});

	it("keeps Gemini Omni on OpenRouter (a language model on the Gateway)", () => {
		expect(
			resolveVideoRoute("google/gemini-omni-1.2-flash", {
				hasFirstFrame: false,
				hasReferences: false,
			}),
		).toEqual({
			provider: "openrouter",
			providerModelId: "google/gemini-omni-1.2-flash",
		});
	});

	it("covers every catalog model", () => {
		for (const modelId of VIDEO_MODEL_IDS) {
			expect(route(modelId)).toBeTruthy();
		}
	});
});

describe("Gateway resolution sizes", () => {
	it("sends Alibaba's own 480P size (854x480 silently renders 1080p)", () => {
		expect(gatewayResolutionFor("alibaba/happywan", "480p", "16:9")).toBe("832x480");
		expect(gatewayResolutionFor("alibaba/happywan", "480p", "9:16")).toBe("480x832");
		// Ratios without a listed size still map to the right tier.
		expect(gatewayResolutionFor("alibaba/happywan", "480p", "21:9")).toBe("832x480");
		expect(gatewayResolutionFor("alibaba/wan-2.6", "720p", "9:16")).toBe("720x1280");
	});

	it("uses standard sizes elsewhere and MiniMax 768P for 720p", () => {
		expect(gatewayResolutionFor("bytedance/seedance-2.5", "480p", "16:9")).toBe(
			"854x480",
		);
		expect(gatewayResolutionFor("google/veo-3.1-lite", "1080p", "9:16")).toBe(
			"1080x1920",
		);
		expect(gatewayResolutionFor("minimax/hailuo-3-max", "720p", "16:9")).toBe(
			"1366x768",
		);
		expect(gatewayResolutionFor("kwaivgi/kling-v3.0-pro", "720p", "16:9")).toBeUndefined();
	});
});

describe("adaptVideoRequest", () => {
	it("builds a HappyWan request with the default model's 480p size", () => {
		const { request, warnings } = adaptVideoRequest({
			params: {
				...defaultVideoParams("alibaba/happywan"),
				resolution: "480p",
				aspectRatio: "16:9",
				durationSeconds: 2,
			},
			fallbackPrompt: "A lamp flickering.",
		});
		expect(warnings).toEqual([]);
		expect(request).toMatchObject({
			modelId: "alibaba/happywan",
			route: { provider: "vercel-ai-gateway", providerModelId: "alibaba/happywan" },
			resolution: "832x480",
			aspectRatio: "16:9",
			durationSeconds: 2,
			generateAudio: false,
		});
		expect(request.providerOptions).toBeUndefined();
	});

	it("sends Kling mode, negative prompt and cfg scale; no resolution", () => {
		const { request } = adaptVideoRequest({
			params: {
				...defaultVideoParams("kwaivgi/kling-v3.0-pro"),
				negativePrompt: "blur",
				cfgScale: 0.5,
				generateAudio: true,
			},
			fallbackPrompt: "Temple bells.",
			firstFrameUrl: "https://r2.example/first.png",
			lastFrameUrl: "https://r2.example/last.png",
		});
		expect(request.route.providerModelId).toBe("klingai/kling-v3.0-i2v");
		expect(request.resolution).toBeUndefined();
		expect(request.generateAudio).toBe(true);
		expect(request.lastFrameUrl).toBe("https://r2.example/last.png");
		expect(request.providerOptions).toEqual({
			klingai: { mode: "pro", negativePrompt: "blur", cfgScale: 0.5 },
		});
	});

	it("routes Wan 2.6 by inputs and omits the aspect ratio", () => {
		const params = defaultVideoParams("alibaba/wan-2.6");
		const withFrame = adaptVideoRequest({
			params,
			fallbackPrompt: "x",
			firstFrameUrl: "https://r2.example/a.png",
			referenceUrls: ["https://r2.example/ref.png"],
		});
		expect(withFrame.request.route.providerModelId).toBe("alibaba/wan-v2.6-i2v");
		expect(withFrame.request.aspectRatio).toBeUndefined();
		expect(withFrame.request.referenceUrls).toBeUndefined();
		expect(withFrame.warnings.join(" ")).toMatch(/frames take precedence/);

		const withRefs = adaptVideoRequest({
			params,
			fallbackPrompt: "x",
			referenceUrls: ["https://r2.example/ref.png"],
		});
		expect(withRefs.request.route.providerModelId).toBe("alibaba/wan-v2.6-r2v");
		expect(withRefs.request.referenceUrls).toEqual(["https://r2.example/ref.png"]);
	});

	it("caps Alibaba negative prompts at 500 characters", () => {
		const { request, warnings } = adaptVideoRequest({
			params: {
				...defaultVideoParams("alibaba/wan-2.7"),
				negativePrompt: "no ".repeat(400),
			},
			fallbackPrompt: "x",
		});
		const negative = request.providerOptions?.alibaba?.negativePrompt;
		expect(typeof negative === "string" && negative.length <= 500).toBe(true);
		expect(warnings.join(" ")).toMatch(/Negative prompt truncated/);
		// Wan 2.7 always renders audio — no flag sent.
		expect(request.generateAudio).toBeUndefined();
	});

	it("drops frames Veo 3.1 Lite cannot use and sends the MiniMax tier", () => {
		const veo = adaptVideoRequest({
			params: defaultVideoParams("google/veo-3.1-lite"),
			fallbackPrompt: "x",
			firstFrameUrl: "https://r2.example/a.png",
		});
		expect(veo.request.firstFrameUrl).toBeUndefined();
		expect(veo.warnings.join(" ")).toMatch(/First-frame image ignored/);

		const minimax = adaptVideoRequest({
			params: defaultVideoParams("minimax/hailuo-3-max"),
			fallbackPrompt: "x",
		});
		expect(minimax.request.providerOptions).toEqual({
			minimax: { resolution: "768P" },
		});
		expect(minimax.request.generateAudio).toBeUndefined();
	});
});

describe("Gemini Omni 1.2 Flash", () => {
	const omni = "google/gemini-omni-1.2-flash";

	it("defaults to 9:16 · 720p · 8s with audio forced on", () => {
		expect(defaultVideoParams(omni)).toEqual({
			modelId: omni,
			aspectRatio: "9:16",
			resolution: "720p",
			durationSeconds: 8,
			generateAudio: true,
		});
	});

	it("never sends an audio flag (OpenRouter rejects false)", () => {
		const { request } = adaptVideoRequest({
			params: { ...defaultVideoParams(omni), generateAudio: false },
			fallbackPrompt: "A temple bell swinging in morning light.",
			referenceUrls: ["https://example.com/a.png"],
		});
		expect(request.generateAudio).toBeUndefined();
		expect(request.route.provider).toBe("openrouter");
		expect(request.resolution).toBeUndefined();
		expect(request.referenceUrls).toHaveLength(1);
		expect(
			validateVideoParams({ ...defaultVideoParams(omni), generateAudio: false })
				.generateAudio,
		).toBe(true);
	});

	it("estimates cost per resolution (matches a real 360p 3s bill)", () => {
		const cost = (resolution: string, durationSeconds: number) =>
			estimateVideoCostUsd({
				...baseParams,
				modelId: omni,
				resolution,
				durationSeconds,
			});
		expect(cost("360p", 3)).toBeCloseTo(0.069516, 6);
		expect(cost("720p", 10)).toBeCloseTo(0.69504, 6);
		expect(cost("4K", 5)).toBeCloseTo(1.04256, 6);
	});

	it("does not flag audio divergence for always-on models", () => {
		const current = { ...defaultVideoParams(omni), generateAudio: false };
		expect(
			planConfigDiverges(current, { ...current, generateAudio: true }),
		).toBe(false);
	});
});
