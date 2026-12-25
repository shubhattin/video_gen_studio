"use node";

/**
 * Async video generation clients.
 *
 * - Vercel AI Gateway: `experimental_startVideo` (POST /v4/ai/video-model/start,
 *   returns a JSON-serialisable `operation` plus
 *   `providerMetadata.gateway.asyncJob.{jobId,status,webhookSigningSecret}`)
 *   and `experimental_getVideoStatus` (POST /v4/ai/video-model/status). With
 *   `webhookUrl` the Gateway also POSTs a signed notification on completion.
 *   Completed videos come back as a URL (provider-hosted, or a Gateway URL
 *   valid ~10 minutes) or inline base64; re-checking the status yields a
 *   fresh URL. Cost is read from the Gateway generation record.
 * - OpenRouter (Gemini Omni only — the Gateway serves Omni as a language
 *   model): POST /api/v1/videos, poll the job's `polling_url`, download
 *   `unsigned_urls[0]`; cost arrives on the completed job's `usage.cost`.
 */

import { experimental_getVideoStatus, experimental_startVideo } from "ai";
import { toFiniteNumber } from "./modelCatalog";
import {
	type OpenRouterFrameImage,
	type OpenRouterVideoJob,
	type OpenRouterVideoSubmitBody,
	openRouterVideoDownloadUrl,
	pollOpenRouterVideoJob,
	submitOpenRouterVideoJob,
} from "./openrouterVideo";
import { getGatewayProvider, getOpenRouterApiKey } from "./providers";
import {
	type AdaptedVideoRequest,
	OPENROUTER_PROVIDER,
	VERCEL_AI_GATEWAY_PROVIDER,
	type VideoProvider,
} from "./videoAdapters";

export type StartedVideoJob = {
	provider: VideoProvider;
	/** Exact provider model the job runs on (Gateway or OpenRouter model ID). */
	providerModelId: string;
	/** Provider job ID (Gateway `job_…` / OpenRouter job ID). */
	jobId: string;
	/** JSON of the opaque operation reference, passed back to status checks. */
	operationJson: string;
	providerStatus?: string;
	/** Present only when a webhook URL was registered. */
	webhookSigningSecret?: string;
	warnings: string[];
};

export type VideoJobRef = {
	provider: VideoProvider;
	providerModelId: string;
	operationJson: string;
};

export type VideoOutput =
	| {
			kind: "url";
			url: string;
			mediaType: string;
			headers?: Record<string, string>;
	  }
	| { kind: "bytes"; bytes: Uint8Array; mediaType: string };

export type VideoJobCheck =
	| { status: "pending"; providerStatus?: string }
	| {
			status: "completed";
			output: VideoOutput;
			/** Gateway generation ID (cost lookup) or OpenRouter generation ID. */
			generationId?: string;
			costUsd?: number;
			warnings: string[];
	  }
	| { status: "failed"; error: string };

type WarningLike = {
	message?: string;
	details?: string;
	feature?: string;
	setting?: string;
};

export function videoWarningMessages(warnings: readonly unknown[] | undefined) {
	return (warnings ?? [])
		.map((warning) => {
			const w = warning as WarningLike;
			return w.message ?? w.details ?? w.feature ?? w.setting;
		})
		.filter((value): value is string => Boolean(value));
}

function imageMediaTypeFromUrl(url: string): string {
	const path = url.split("?")[0]?.toLowerCase() ?? "";
	if (path.endsWith(".jpg") || path.endsWith(".jpeg")) return "image/jpeg";
	if (path.endsWith(".webp")) return "image/webp";
	if (path.endsWith(".gif")) return "image/gif";
	return "image/png";
}

type GatewayAsyncJob = {
	jobId?: string;
	status?: string;
	webhookSigningSecret?: string;
};

function gatewayMetadata(providerMetadata: unknown): {
	asyncJob?: GatewayAsyncJob;
	generationId?: string;
	cost?: unknown;
} {
	const gateway = (providerMetadata as { gateway?: unknown } | undefined)
		?.gateway;
	return gateway && typeof gateway === "object"
		? (gateway as {
				asyncJob?: GatewayAsyncJob;
				generationId?: string;
				cost?: unknown;
			})
		: {};
}

// ── Vercel AI Gateway ───────────────────────────────────────────────────

async function startGatewayVideoJob(
	request: AdaptedVideoRequest,
	options: { webhookUrl?: string },
): Promise<StartedVideoJob> {
	const providerModelId = request.route.providerModelId;
	const frameImages = [
		...(request.firstFrameUrl
			? [{ image: request.firstFrameUrl, frameType: "first_frame" as const }]
			: []),
		...(request.lastFrameUrl
			? [{ image: request.lastFrameUrl, frameType: "last_frame" as const }]
			: []),
	];
	const result = await experimental_startVideo({
		model: getGatewayProvider().videoModel(providerModelId),
		prompt: request.prompt,
		duration: request.durationSeconds,
		...(request.aspectRatio ? { aspectRatio: request.aspectRatio } : {}),
		...(request.resolution ? { resolution: request.resolution } : {}),
		...(request.generateAudio !== undefined
			? { generateAudio: request.generateAudio }
			: {}),
		...(frameImages.length > 0 ? { frameImages } : {}),
		...(request.referenceUrls?.length
			? {
					inputReferences: request.referenceUrls.map((url) => ({
						data: url,
						mediaType: imageMediaTypeFromUrl(url),
					})),
				}
			: {}),
		...(request.providerOptions
			? { providerOptions: request.providerOptions }
			: {}),
		...(options.webhookUrl ? { webhookUrl: options.webhookUrl } : {}),
	});
	const { asyncJob } = gatewayMetadata(result.providerMetadata);
	const operationJobId = (result.operation as { gatewayJobId?: unknown } | null)
		?.gatewayJobId;
	const jobId =
		asyncJob?.jobId ??
		(typeof operationJobId === "string" ? operationJobId : undefined);
	if (!jobId) {
		throw new Error("The video provider did not return a job id.");
	}
	return {
		provider: VERCEL_AI_GATEWAY_PROVIDER,
		providerModelId,
		jobId,
		operationJson: JSON.stringify(result.operation),
		providerStatus: asyncJob?.status,
		webhookSigningSecret: options.webhookUrl
			? asyncJob?.webhookSigningSecret
			: undefined,
		warnings: videoWarningMessages(result.warnings),
	};
}

async function checkGatewayVideoJob(job: VideoJobRef): Promise<VideoJobCheck> {
	const status = await experimental_getVideoStatus(
		getGatewayProvider().videoModel(job.providerModelId),
		{ operation: JSON.parse(job.operationJson) },
	);
	const meta = gatewayMetadata(status.providerMetadata);
	if (status.status === "pending") {
		return { status: "pending", providerStatus: meta.asyncJob?.status };
	}
	if (status.status === "error") {
		return {
			status: "failed",
			error: status.error || "Video generation failed.",
		};
	}
	const video = status.videos[0];
	let output: VideoOutput | undefined;
	if (video?.type === "url") {
		output = { kind: "url", url: video.url, mediaType: video.mediaType };
	} else if (video?.type === "base64") {
		output = {
			kind: "bytes",
			bytes: new Uint8Array(Buffer.from(video.data, "base64")),
			mediaType: video.mediaType,
		};
	} else if (video?.type === "binary") {
		output = { kind: "bytes", bytes: video.data, mediaType: video.mediaType };
	}
	if (!output) {
		return {
			status: "failed",
			error:
				video?.type === "uploaded"
					? "The video was delivered to external storage and cannot be downloaded."
					: "The video provider returned no video.",
		};
	}
	return {
		status: "completed",
		output,
		generationId:
			typeof meta.generationId === "string" ? meta.generationId : undefined,
		costUsd: toFiniteNumber(meta.cost),
		warnings: videoWarningMessages(status.warnings),
	};
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Billed cost of a Gateway generation. Video status responses carry no cost,
 * but the generation record does (`totalCost`, verified to match the
 * catalog rate). It can lag completion slightly, so retry briefly.
 */
export async function fetchGatewayGenerationCostUsd(
	generationId: string,
	attempts = 3,
): Promise<number | undefined> {
	for (let attempt = 0; attempt < attempts; attempt++) {
		try {
			const info = await getGatewayProvider().getGenerationInfo({
				id: generationId,
			});
			const cost = toFiniteNumber(
				(info as { totalCost?: unknown }).totalCost,
			);
			if (cost != null) return cost;
		} catch {
			// Not indexed yet (or transient) — retry below.
		}
		if (attempt < attempts - 1) await sleep(1500 * (attempt + 1));
	}
	return undefined;
}

// ── OpenRouter (Gemini Omni) ────────────────────────────────────────────

type OpenRouterOperation = { jobId: string; pollingUrl: string };

async function startOpenRouterVideoJob(
	request: AdaptedVideoRequest,
): Promise<StartedVideoJob> {
	const providerModelId = request.route.providerModelId;
	const body: OpenRouterVideoSubmitBody = {
		model: providerModelId,
		prompt: request.prompt,
		duration: request.durationSeconds,
		// OpenRouter takes the tier label itself ("720p").
		resolution: request.resolutionLabel,
		...(request.aspectRatio ? { aspect_ratio: request.aspectRatio } : {}),
		...(request.generateAudio !== undefined
			? { generate_audio: request.generateAudio }
			: {}),
	};
	const frameImages: OpenRouterFrameImage[] = [
		...(request.firstFrameUrl
			? [
					{
						type: "image_url" as const,
						image_url: { url: request.firstFrameUrl },
						frame_type: "first_frame" as const,
					},
				]
			: []),
		...(request.lastFrameUrl
			? [
					{
						type: "image_url" as const,
						image_url: { url: request.lastFrameUrl },
						frame_type: "last_frame" as const,
					},
				]
			: []),
	];
	if (frameImages.length > 0) {
		body.frame_images = frameImages;
	} else if (request.referenceUrls?.length) {
		body.input_references = request.referenceUrls.map((url) => ({
			type: "image_url" as const,
			image_url: { url },
		}));
	}
	const job = await submitOpenRouterVideoJob(getOpenRouterApiKey(), body);
	const operation: OpenRouterOperation = {
		jobId: job.id,
		pollingUrl: job.polling_url,
	};
	return {
		provider: OPENROUTER_PROVIDER,
		providerModelId,
		jobId: job.id,
		operationJson: JSON.stringify(operation),
		providerStatus: job.status,
		warnings: [],
	};
}

/** Pure mapping from a polled OpenRouter job to a job check (unit-tested). */
export function openRouterJobToVideoCheck(
	job: OpenRouterVideoJob,
	apiKey: string,
): VideoJobCheck {
	if (job.status === "completed") {
		return {
			status: "completed",
			output: {
				kind: "url",
				url: openRouterVideoDownloadUrl(job),
				mediaType: "video/mp4",
				headers: { Authorization: `Bearer ${apiKey}` },
			},
			generationId: job.generation_id,
			costUsd: toFiniteNumber(job.usage?.cost),
			warnings: [],
		};
	}
	if (
		job.status === "failed" ||
		job.status === "cancelled" ||
		job.status === "expired"
	) {
		return {
			status: "failed",
			error: job.error ?? `Video generation ${job.status} (job ${job.id}).`,
		};
	}
	return { status: "pending", providerStatus: job.status };
}

async function checkOpenRouterVideoJob(job: VideoJobRef): Promise<VideoJobCheck> {
	const operation = JSON.parse(job.operationJson) as OpenRouterOperation;
	const apiKey = getOpenRouterApiKey();
	const polled = await pollOpenRouterVideoJob(apiKey, {
		id: operation.jobId,
		polling_url: operation.pollingUrl,
	});
	return openRouterJobToVideoCheck(polled, apiKey);
}

// ── Provider-neutral entry points ───────────────────────────────────────

export async function startVideoJob(
	request: AdaptedVideoRequest,
	options: { webhookUrl?: string } = {},
): Promise<StartedVideoJob> {
	return request.route.provider === OPENROUTER_PROVIDER
		? await startOpenRouterVideoJob(request)
		: await startGatewayVideoJob(request, options);
}

export async function checkVideoJob(job: VideoJobRef): Promise<VideoJobCheck> {
	return job.provider === OPENROUTER_PROVIDER
		? await checkOpenRouterVideoJob(job)
		: await checkGatewayVideoJob(job);
}

export async function downloadVideoOutput(
	output: VideoOutput,
): Promise<{ bytes: Uint8Array; mimeType: string }> {
	if (output.kind === "bytes") {
		return { bytes: output.bytes, mimeType: output.mediaType || "video/mp4" };
	}
	const response = await fetch(output.url, { headers: output.headers });
	if (!response.ok) {
		throw new Error(`Video download failed (HTTP ${response.status}).`);
	}
	const bytes = new Uint8Array(await response.arrayBuffer());
	const contentType = response.headers.get("content-type")?.split(";")[0]?.trim();
	return {
		bytes,
		mimeType:
			contentType && contentType.startsWith("video/")
				? contentType
				: output.mediaType || "video/mp4",
	};
}

// ── Live pricing (public catalog, no auth) ──────────────────────────────

export const GATEWAY_MODELS_URL = "https://ai-gateway.vercel.sh/v1/models";

export async function fetchGatewayVideoModels(): Promise<
	Array<{ id: string; type?: string; pricing?: unknown }>
> {
	const response = await fetch(GATEWAY_MODELS_URL);
	if (!response.ok) {
		throw new Error(`Model catalog request failed (HTTP ${response.status}).`);
	}
	const json = (await response.json()) as {
		data?: Array<{ id: string; type?: string; pricing?: unknown }>;
	};
	return (json.data ?? []).filter((model) => model.type === "video");
}
