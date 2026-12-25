"use node";

/**
 * Async video generation through Vercel AI Gateway.
 *
 * `experimental_startVideo` (POST /v4/ai/video-model/start) returns a
 * JSON-serialisable `operation` plus
 * `providerMetadata.gateway.asyncJob.{jobId,status,webhookSigningSecret}`;
 * `experimental_getVideoStatus` (POST /v4/ai/video-model/status) checks it.
 * With `webhookUrl` the Gateway also POSTs a signed notification on
 * completion. Completed videos come back as a URL (provider-hosted, or a
 * Gateway URL valid ~10 minutes) or inline base64; re-checking the status
 * yields a fresh URL. Cost is read from the Gateway generation record.
 */

import { experimental_getVideoStatus, experimental_startVideo } from "ai";
import { toFiniteNumber } from "./modelCatalog";
import { getGatewayProvider } from "./providers";
import {
	type AdaptedVideoRequest,
	VERCEL_AI_GATEWAY_PROVIDER,
	type VideoProvider,
} from "./videoAdapters";

export type StartedVideoJob = {
	provider: VideoProvider;
	/** Exact Gateway model the job runs on (e.g. alibaba/wan-v2.6-i2v). */
	providerModelId: string;
	/** Gateway job ID (`job_…`). */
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
	| { kind: "url"; url: string; mediaType: string }
	| { kind: "bytes"; bytes: Uint8Array; mediaType: string };

export type VideoJobCheck =
	| { status: "pending"; providerStatus?: string }
	| {
			status: "completed";
			output: VideoOutput;
			/** Gateway generation ID (cost lookup). */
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

const VIDEO_START_TIMEOUT_MS = 60 * 1000;
const VIDEO_STATUS_TIMEOUT_MS = 30 * 1000;
const VIDEO_DOWNLOAD_TIMEOUT_MS = 2 * 60 * 1000;
const GENERATION_COST_TIMEOUT_MS = 10 * 1000;
const CATALOG_FETCH_TIMEOUT_MS = 30 * 1000;

/**
 * True when a status-check error will not succeed on retry (bad API key,
 * unknown/invalid job, malformed stored operation). Network glitches,
 * timeouts, 408, 429 and 5xx are transient and return false.
 */
export function isPermanentVideoStatusError(error: unknown): boolean {
	if (error instanceof SyntaxError) {
		return true;
	}
	if (!error || typeof error !== "object") {
		return false;
	}
	const statusCode = (error as { statusCode?: unknown }).statusCode;
	if (typeof statusCode === "number") {
		return (
			statusCode >= 400 &&
			statusCode < 500 &&
			statusCode !== 408 &&
			statusCode !== 429
		);
	}
	return false;
}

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
		abortSignal: AbortSignal.timeout(VIDEO_START_TIMEOUT_MS),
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
		{
			operation: JSON.parse(job.operationJson),
			abortSignal: AbortSignal.timeout(VIDEO_STATUS_TIMEOUT_MS),
		},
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

function withRequestTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error("Request timed out.")), ms);
	});
	return Promise.race([promise, timeout]).finally(() => {
		if (timer !== undefined) clearTimeout(timer);
	});
}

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
			const info = await withRequestTimeout(
				getGatewayProvider().getGenerationInfo({
					id: generationId,
				}),
				GENERATION_COST_TIMEOUT_MS,
			);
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

// ── Entry points ────────────────────────────────────────────────────────

export async function startVideoJob(
	request: AdaptedVideoRequest,
	options: { webhookUrl?: string } = {},
): Promise<StartedVideoJob> {
	return await startGatewayVideoJob(request, options);
}

export async function checkVideoJob(job: VideoJobRef): Promise<VideoJobCheck> {
	return await checkGatewayVideoJob(job);
}

export async function downloadVideoOutput(
	output: VideoOutput,
): Promise<{ bytes: Uint8Array; mimeType: string }> {
	if (output.kind === "bytes") {
		return { bytes: output.bytes, mimeType: output.mediaType || "video/mp4" };
	}
	// Gateway / provider-hosted URLs are pre-signed: a plain GET, no auth header.
	const response = await fetch(output.url, {
		signal: AbortSignal.timeout(VIDEO_DOWNLOAD_TIMEOUT_MS),
	});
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
	const response = await fetch(GATEWAY_MODELS_URL, {
		signal: AbortSignal.timeout(CATALOG_FETCH_TIMEOUT_MS),
	});
	if (!response.ok) {
		throw new Error(`Model catalog request failed (HTTP ${response.status}).`);
	}
	const json = (await response.json()) as {
		data?: Array<{ id: string; type?: string; pricing?: unknown }>;
	};
	return (json.data ?? []).filter((model) => model.type === "video");
}
