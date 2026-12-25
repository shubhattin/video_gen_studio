import { beforeEach, describe, expect, it, vi } from "vitest";

const startVideoMock = vi.hoisted(() => vi.fn());
const getVideoStatusMock = vi.hoisted(() => vi.fn());
const getGenerationInfoMock = vi.hoisted(() => vi.fn());

vi.mock("ai", async (importOriginal) => ({
	...(await importOriginal<typeof import("ai")>()),
	experimental_startVideo: startVideoMock,
	experimental_getVideoStatus: getVideoStatusMock,
}));
vi.mock("./providers", () => ({
	getOpenRouterApiKey: () => "or-test-key",
	getGatewayProvider: () => ({
		videoModel: (modelId: string) => ({ modelId }),
		getGenerationInfo: getGenerationInfoMock,
	}),
}));

import { defaultVideoParams } from "./schemas";
import { adaptVideoRequest } from "./videoAdapters";
import {
	checkVideoJob,
	fetchGatewayGenerationCostUsd,
	openRouterJobToVideoCheck,
	startVideoJob,
} from "./videoProviders";

beforeEach(() => {
	for (const mock of [
		startVideoMock,
		getVideoStatusMock,
		getGenerationInfoMock,
	]) {
		mock.mockReset();
	}
});

describe("Vercel AI Gateway video jobs", () => {
	it("starts a job with frames, references, size, options and a webhook", async () => {
		startVideoMock.mockResolvedValue({
			operation: { gatewayJobId: "job_1" },
			warnings: [{ type: "unsupported", feature: "seed", details: "seed ignored" }],
			providerMetadata: {
				gateway: {
					asyncJob: { jobId: "job_1", status: "queued", webhookSigningSecret: "s3cret" },
				},
			},
			response: { timestamp: new Date(), modelId: "alibaba/happywan", headers: {} },
		});
		const { request } = adaptVideoRequest({
			params: {
				...defaultVideoParams("alibaba/happywan"),
				resolution: "480p",
				aspectRatio: "16:9",
				durationSeconds: 2,
			},
			fallbackPrompt: "A lamp.",
			firstFrameUrl: "https://r2.example/first.jpg?sig=1",
			lastFrameUrl: "https://r2.example/last.png?sig=2",
		});
		const started = await startVideoJob(request, {
			webhookUrl: "https://demo.convex.site/webhooks/video",
		});
		expect(started).toEqual({
			provider: "vercel-ai-gateway",
			providerModelId: "alibaba/happywan",
			jobId: "job_1",
			operationJson: '{"gatewayJobId":"job_1"}',
			providerStatus: "queued",
			webhookSigningSecret: "s3cret",
			warnings: ["seed ignored"],
		});
		const args = startVideoMock.mock.calls[0]![0];
		expect(args).toMatchObject({
			model: { modelId: "alibaba/happywan" },
			prompt: "A lamp.",
			duration: 2,
			aspectRatio: "16:9",
			resolution: "832x480",
			generateAudio: false,
			webhookUrl: "https://demo.convex.site/webhooks/video",
			frameImages: [
				{ image: "https://r2.example/first.jpg?sig=1", frameType: "first_frame" },
				{ image: "https://r2.example/last.png?sig=2", frameType: "last_frame" },
			],
		});
		expect(args).not.toHaveProperty("inputReferences");
	});

	it("tags reference images with a media type and drops the secret without a webhook", async () => {
		startVideoMock.mockResolvedValue({
			operation: { gatewayJobId: "job_2" },
			warnings: [],
			providerMetadata: {
				gateway: { asyncJob: { jobId: "job_2", status: "queued", webhookSigningSecret: "x" } },
			},
			response: { timestamp: new Date(), modelId: "m", headers: {} },
		});
		const { request } = adaptVideoRequest({
			params: defaultVideoParams("bytedance/seedance-2.5"),
			fallbackPrompt: "x",
			referenceUrls: ["https://r2.example/ref.jpeg?sig=1"],
		});
		const started = await startVideoJob(request);
		expect(started.webhookSigningSecret).toBeUndefined();
		expect(startVideoMock.mock.calls[0]![0].inputReferences).toEqual([
			{ data: "https://r2.example/ref.jpeg?sig=1", mediaType: "image/jpeg" },
		]);
	});

	const ref = {
		provider: "vercel-ai-gateway" as const,
		providerModelId: "alibaba/happywan",
		operationJson: '{"gatewayJobId":"job_1"}',
	};

	it("maps pending / error / completed status responses", async () => {
		getVideoStatusMock.mockResolvedValueOnce({
			status: "pending",
			providerMetadata: { gateway: { asyncJob: { status: "running" } } },
		});
		expect(await checkVideoJob(ref)).toEqual({
			status: "pending",
			providerStatus: "running",
		});
		expect(getVideoStatusMock.mock.calls[0]![1]).toEqual({
			operation: { gatewayJobId: "job_1" },
		});

		getVideoStatusMock.mockResolvedValueOnce({ status: "error", error: "Content blocked" });
		expect(await checkVideoJob(ref)).toEqual({
			status: "failed",
			error: "Content blocked",
		});

		getVideoStatusMock.mockResolvedValueOnce({
			status: "completed",
			videos: [{ type: "url", url: "https://cdn.example/v.mp4", mediaType: "video/mp4" }],
			warnings: [],
			providerMetadata: { gateway: { generationId: "gen_1", cost: "0.1" } },
		});
		expect(await checkVideoJob(ref)).toEqual({
			status: "completed",
			output: { kind: "url", url: "https://cdn.example/v.mp4", mediaType: "video/mp4" },
			generationId: "gen_1",
			costUsd: 0.1,
			warnings: [],
		});

		getVideoStatusMock.mockResolvedValueOnce({
			status: "completed",
			videos: [{ type: "base64", data: "AAEC", mediaType: "video/mp4" }],
			warnings: [],
		});
		const inline = await checkVideoJob(ref);
		expect(inline.status === "completed" && inline.output).toEqual({
			kind: "bytes",
			bytes: new Uint8Array([0, 1, 2]),
			mediaType: "video/mp4",
		});
	});

	it("reads the billed cost from the generation record (numeric or string)", async () => {
		getGenerationInfoMock.mockResolvedValueOnce({ totalCost: 0.1 });
		expect(await fetchGatewayGenerationCostUsd("gen_1")).toBe(0.1);
		getGenerationInfoMock.mockResolvedValueOnce({ totalCost: "0.0194" });
		expect(await fetchGatewayGenerationCostUsd("gen_2")).toBeCloseTo(0.0194, 6);
		getGenerationInfoMock.mockRejectedValue(new Error("not found"));
		expect(await fetchGatewayGenerationCostUsd("gen_3", 1)).toBeUndefined();
	});
});

describe("Gemini Omni video jobs (OpenRouter)", () => {
	it("submits frames and the tier label, never generate_audio", async () => {
		const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
			Response.json({
				id: "or_job_1",
				polling_url: "https://openrouter.ai/api/v1/videos/or_job_1",
				status: "pending",
			}),
		);
		const { request } = adaptVideoRequest({
			params: {
				...defaultVideoParams("google/gemini-omni-1.2-flash"),
				resolution: "720p",
				aspectRatio: "16:9",
				durationSeconds: 5,
			},
			fallbackPrompt: "A bell.",
			firstFrameUrl: "https://r2.example/first.png",
			lastFrameUrl: "https://r2.example/last.png",
		});
		const started = await startVideoJob(request, {
			webhookUrl: "https://demo.convex.site/webhooks/video",
		});
		expect(started).toEqual({
			provider: "openrouter",
			providerModelId: "google/gemini-omni-1.2-flash",
			jobId: "or_job_1",
			operationJson: JSON.stringify({
				jobId: "or_job_1",
				pollingUrl: "https://openrouter.ai/api/v1/videos/or_job_1",
			}),
			providerStatus: "pending",
			warnings: [],
		});
		expect(startVideoMock).not.toHaveBeenCalled();
		const [url, init] = fetchMock.mock.calls[0]!;
		expect(url).toBe("https://openrouter.ai/api/v1/videos");
		expect((init?.headers as Record<string, string>).Authorization).toBe(
			"Bearer or-test-key",
		);
		expect(JSON.parse(String(init?.body))).toEqual({
			model: "google/gemini-omni-1.2-flash",
			prompt: "A bell.",
			duration: 5,
			resolution: "720p",
			aspect_ratio: "16:9",
			frame_images: [
				{
					type: "image_url",
					image_url: { url: "https://r2.example/first.png" },
					frame_type: "first_frame",
				},
				{
					type: "image_url",
					image_url: { url: "https://r2.example/last.png" },
					frame_type: "last_frame",
				},
			],
		});
		fetchMock.mockRestore();
	});

	it("maps polled jobs, including cost and the authenticated download", async () => {
		expect(
			openRouterJobToVideoCheck(
				{ id: "j", polling_url: "p", status: "in_progress" },
				"k",
			),
		).toEqual({ status: "pending", providerStatus: "in_progress" });
		expect(
			openRouterJobToVideoCheck(
				{ id: "j", polling_url: "p", status: "failed", error: "Blocked" },
				"k",
			),
		).toEqual({ status: "failed", error: "Blocked" });
		expect(
			openRouterJobToVideoCheck(
				{
					id: "j",
					polling_url: "p",
					status: "completed",
					generation_id: "gen_or",
					unsigned_urls: ["https://cdn.openrouter.ai/v.mp4"],
					usage: { cost: 0.069516 },
				},
				"k",
			),
		).toEqual({
			status: "completed",
			output: {
				kind: "url",
				url: "https://cdn.openrouter.ai/v.mp4",
				mediaType: "video/mp4",
				headers: { Authorization: "Bearer k" },
			},
			generationId: "gen_or",
			costUsd: 0.069516,
			warnings: [],
		});

		const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
			Response.json({
				id: "or_job_1",
				polling_url: "https://openrouter.ai/api/v1/videos/or_job_1",
				status: "in_progress",
			}),
		);
		expect(
			await checkVideoJob({
				provider: "openrouter",
				providerModelId: "google/gemini-omni-1.2-flash",
				operationJson: JSON.stringify({
					jobId: "or_job_1",
					pollingUrl: "https://openrouter.ai/api/v1/videos/or_job_1",
				}),
			}),
		).toEqual({ status: "pending", providerStatus: "in_progress" });
		expect(fetchMock.mock.calls[0]![0]).toBe(
			"https://openrouter.ai/api/v1/videos/or_job_1",
		);
		fetchMock.mockRestore();
	});
});
