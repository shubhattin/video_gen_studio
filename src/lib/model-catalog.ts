import {
	type CachedVideoModelPricing,
	formatGatewayVideoPricing,
} from "../../convex/lib/modelCatalog";

export {
	type AspectRatio,
	type CachedVideoModelPricing,
	DEFAULT_VIDEO_MODEL_ID,
	effectiveGenerateAudio,
	estimateAudioUsdPerSecondFromGatewayPricing,
	estimateUsdPerSecondFromGatewayPricing,
	familyForVideoModel,
	formatGatewayVideoPricing,
	GPT_IMAGE_ESTIMATES_USD,
	groupVideoModelsByFamily,
	type ImageQuality,
	type ImageSize,
	isVideoModelId,
	type LivePricingByModelId,
	MODEL_CAPABILITY_PROFILES,
	type ModelCapabilityProfile,
	PLANNER_MODEL_ID,
	PROMPT_METER_THRESHOLD_PERCENT,
	REFERENCE_IMAGE_MODEL_ID,
	type ResolutionLabel,
	resolveVideoModelAudioPrice,
	resolveVideoModelSortPrice,
	sortVideoModelsByPrice,
	VIDEO_MODEL_FAMILY_META,
	VIDEO_MODEL_IDS,
	type VideoModelFamily,
	type VideoModelId,
} from "../../convex/lib/modelCatalog";

export {
	defaultImageConfig,
	defaultVideoParams,
	normalizePersistedPlanConfig,
} from "../../convex/lib/schemas";

/**
 * Index the cached live Gateway pricing (`getCachedVideoCatalog().models`)
 * by app-level model ID, plus a short display summary per model.
 */
export function buildLivePricingMaps(models: unknown) {
	const gatewayById = new Map<string, { output?: string }>();
	const livePricingById = new Map<string, CachedVideoModelPricing>();
	if (Array.isArray(models)) {
		for (const entry of models as CachedVideoModelPricing[]) {
			if (!entry?.id || !entry.pricing) continue;
			livePricingById.set(entry.id, entry);
			const summary = formatGatewayVideoPricing(entry.pricing, {
				mode: entry.mode,
			});
			if (summary) gatewayById.set(entry.id, { output: summary });
		}
	}
	return { gatewayById, livePricingById };
}
