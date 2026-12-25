import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalMutation, type MutationCtx } from "../_generated/server";
import {
	galleryImageSourceValidator,
	lastModelParamsUsedValidator,
	mediaMetaValidator,
	modelStudioStatusValidator,
	runStatusValidator,
	shlokaPlanStatusValidator,
	videoJobStatusValidator,
	videoParamsValidator,
	videoSceneValidator,
} from "../schema";
import {
	assertCanAddRevision,
	replaceRevision,
	requireRevision,
} from "../lib/revisions";
import { VIDEO_CATALOG_CACHE_KEY } from "../lib/modelCatalog";
import { uniqueIds } from "./media";

async function scheduleObjectDeletes(
	ctx: MutationCtx,
	objectKeys: Array<string | undefined | null>,
) {
	const keys = [
		...new Set(objectKeys.filter((key): key is string => Boolean(key))),
	];
	if (keys.length === 0) {
		return;
	}
	await ctx.scheduler.runAfter(0, internal.studio.r2.deleteObjects, {
		objectKeys: keys,
	});
}

const galleryVideoInsertValidator = v.object({
	objectKey: v.string(),
	meta: mediaMetaValidator,
	/** Provider job ID (legacy field name). */
	openRouterJobId: v.string(),
	/** Provider generation ID (legacy field name). */
	openRouterGenerationId: v.optional(v.string()),
	provider: v.optional(v.string()),
	providerModelId: v.optional(v.string()),
	actualCostUsd: v.optional(v.number()),
	timeTakenMs: v.optional(v.number()),
	videoParams: videoParamsValidator,
	videoPrompt: v.optional(v.string()),
	warnings: v.optional(v.array(v.string())),
	createdAt: v.number(),
});

const TERMINAL_VIDEO_JOB_STATUSES = new Set([
	"completed",
	"failed",
	"cancelled",
	"expired",
]);

/**
 * How long one worker (webhook handler or poller) may hold a finished job
 * while it downloads + stores the video before another worker may retry.
 */
export const VIDEO_JOB_FINALIZE_LEASE_MS = 5 * 60 * 1000;

// ── Async video job records (webhook + poll continuation) ───────────────

export const createVideoJobRecord = internalMutation({
	args: {
		jobId: v.string(),
		status: videoJobStatusValidator,
		provider: v.string(),
		providerModelId: v.string(),
		operationJson: v.string(),
		webhookSigningSecret: v.optional(v.string()),
		generationId: v.optional(v.string()),
		errorMessage: v.optional(v.string()),
		runId: v.optional(v.id("generationRuns")),
		planId: v.optional(v.id("shlokaPlans")),
		planRevisionIndex: v.optional(v.number()),
		modelStudioRunId: v.optional(v.id("modelStudioRuns")),
		videoParams: videoParamsValidator,
		videoPrompt: v.optional(v.string()),
		warnings: v.optional(v.array(v.string())),
	},
	returns: v.id("openRouterVideoJobs"),
	handler: async (ctx, args) => {
		const now = Date.now();
		return await ctx.db.insert("openRouterVideoJobs", {
			jobId: args.jobId,
			status: args.status,
			provider: args.provider,
			providerModelId: args.providerModelId,
			operationJson: args.operationJson,
			webhookSigningSecret: args.webhookSigningSecret,
			generationId: args.generationId,
			errorMessage: args.errorMessage,
			runId: args.runId,
			planId: args.planId,
			planRevisionIndex: args.planRevisionIndex,
			modelStudioRunId: args.modelStudioRunId,
			videoParams: args.videoParams,
			videoPrompt: args.videoPrompt,
			warnings: args.warnings,
			createdAt: now,
			updatedAt: now,
		});
	},
});

/**
 * Move a job to a new status. Terminal states are final: once a job is
 * completed or failed (by the webhook handler or a poller), later calls are
 * ignored, so the two paths can race without double-reporting. Returns
 * whether the status changed.
 */
export const setVideoJobStatus = internalMutation({
	args: {
		jobRecordId: v.id("openRouterVideoJobs"),
		status: videoJobStatusValidator,
		generationId: v.optional(v.string()),
		errorMessage: v.optional(v.string()),
	},
	returns: v.boolean(),
	handler: async (ctx, args) => {
		const job = await ctx.db.get(args.jobRecordId);
		if (!job || TERMINAL_VIDEO_JOB_STATUSES.has(job.status)) {
			return false;
		}
		await ctx.db.patch(args.jobRecordId, {
			status: args.status,
			generationId: args.generationId,
			errorMessage: args.errorMessage,
			...(TERMINAL_VIDEO_JOB_STATUSES.has(args.status)
				? { finalizingAt: undefined }
				: {}),
			updatedAt: Date.now(),
		});
		return true;
	},
});

/**
 * Take the finalize lease for a finished job before downloading it, so the
 * webhook handler and the polling fallback never store the same video twice.
 * "done": already terminal — nothing to do. "busy": another worker holds a
 * fresh lease. "claimed": the caller owns the job until it marks it terminal
 * (or the lease expires, e.g. if that action crashed).
 */
export const claimVideoJobCompletion = internalMutation({
	args: {
		jobRecordId: v.id("openRouterVideoJobs"),
	},
	returns: v.union(v.literal("claimed"), v.literal("busy"), v.literal("done")),
	handler: async (ctx, args) => {
		const job = await ctx.db.get(args.jobRecordId);
		if (!job || TERMINAL_VIDEO_JOB_STATUSES.has(job.status)) {
			return "done" as const;
		}
		const now = Date.now();
		if (
			job.finalizingAt !== undefined &&
			now - job.finalizingAt < VIDEO_JOB_FINALIZE_LEASE_MS
		) {
			return "busy" as const;
		}
		await ctx.db.patch(args.jobRecordId, { finalizingAt: now, updatedAt: now });
		return "claimed" as const;
	},
});

// ── Run-level ───────────────────────────────────────────────────────────

export const setRunStatus = internalMutation({
	args: {
		runId: v.id("generationRuns"),
		status: runStatusValidator,
		lastError: v.optional(v.string()),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		const run = await ctx.db.get(args.runId);
		if (!run) {
			throw new Error("Run not found.");
		}
		await ctx.db.patch(args.runId, {
			status: args.status,
			lastError: args.lastError,
			updatedAt: Date.now(),
		});
		return null;
	},
});

export const setRunTitle = internalMutation({
	args: {
		runId: v.id("generationRuns"),
		title: v.string(),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		const run = await ctx.db.get(args.runId);
		if (!run) {
			throw new Error("Run not found.");
		}
		const trimmed = args.title.trim();
		if (!trimmed) {
			return null;
		}
		await ctx.db.patch(args.runId, {
			title: trimmed.slice(0, 90),
			updatedAt: Date.now(),
		});
		return null;
	},
});

export const setRunWarnings = internalMutation({
	args: {
		runId: v.id("generationRuns"),
		warnings: v.optional(v.array(v.string())),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		await ctx.db.patch(args.runId, {
			warnings: args.warnings,
			updatedAt: Date.now(),
		});
		return null;
	},
});

// ── Shloka plans ────────────────────────────────────────────────────────

export const setPlanStatus = internalMutation({
	args: {
		planId: v.id("shlokaPlans"),
		status: shlokaPlanStatusValidator,
		lastError: v.optional(v.string()),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		const plan = await ctx.db.get(args.planId);
		if (!plan) {
			throw new Error("Plan not found.");
		}
		await ctx.db.patch(args.planId, {
			status: args.status,
			lastError: args.lastError,
			updatedAt: Date.now(),
		});
		return null;
	},
});

/**
 * Commit a planner turn. Without parentIndex this is generate / regenerate:
 * every revision is replaced by a single root (fresh conversation). With
 * parentIndex it is a revise: the turn is appended and becomes active.
 */
export const commitPlanRevision = internalMutation({
	args: {
		planId: v.id("shlokaPlans"),
		parentIndex: v.optional(v.number()),
		revisionPrompt: v.optional(v.string()),
		userMessage: v.string(),
		imagePrompt: v.string(),
		videoScenes: v.array(videoSceneValidator),
		generalVideoInstructions: v.optional(v.string()),
		expectedIdealVideoDuration: v.optional(v.number()),
		plannerModel: v.string(),
		plannerReasoning: v.string(),
		/** Root only: resolved system prompt the conversation runs on. */
		plannerSystemPrompt: v.optional(v.string()),
		plannerSystemPromptTemplateId: v.optional(v.id("systemPromptTemplates")),
		lastModelParamsUsed: lastModelParamsUsedValidator,
		warnings: v.optional(v.array(v.string())),
	},
	returns: v.number(),
	handler: async (ctx, args) => {
		const plan = await ctx.db.get(args.planId);
		if (!plan) {
			throw new Error("Plan not found.");
		}
		const now = Date.now();
		const revision = {
			parentIndex: args.parentIndex,
			revisionPrompt: args.revisionPrompt,
			userMessage: args.userMessage,
			imagePrompt: args.imagePrompt,
			videoScenes: args.videoScenes,
			generalVideoInstructions: args.generalVideoInstructions?.trim() || undefined,
			expectedIdealVideoDuration: args.expectedIdealVideoDuration,
			lastModelParamsUsed: args.lastModelParamsUsed,
			plannerModel: args.plannerModel,
			plannerReasoning: args.plannerReasoning,
			createdAt: now,
		};
		const isRevise = args.parentIndex !== undefined;
		const existing = plan.revisions ?? [];
		if (isRevise) {
			requireRevision(existing, args.parentIndex!);
			assertCanAddRevision(existing);
		}
		const revisions = isRevise ? [...existing, revision] : [revision];
		const revisionIndex = revisions.length - 1;
		await ctx.db.patch(args.planId, {
			status: "ready",
			revisions,
			activeRevisionIndex: revisionIndex,
			...(isRevise
				? {}
				: {
						plannerSystemPrompt: args.plannerSystemPrompt,
						plannerSystemPromptTemplateId: args.plannerSystemPromptTemplateId,
					}),
			videoParams: {
				...plan.videoParams,
				durationSeconds: args.lastModelParamsUsed.durationSeconds,
				generateDuration: args.lastModelParamsUsed.generateDuration,
			},
			warnings: args.warnings,
			lastError: undefined,
			updatedAt: now,
		});
		await ctx.db.patch(plan.runId, {
			status: "plan_ready",
			lastError: undefined,
			updatedAt: now,
		});
		await ctx.scheduler.runAfter(
			0,
			internal.studio.actions.refreshPlanPromptSummary,
			{ planId: args.planId, revisionIndex },
		);
		return revisionIndex;
	},
});

/**
 * Patch one revision's Luna summary cache. Pass no summary to clear it
 * (prompt under limit, or its source changed).
 */
export const setPlanPromptSummaryCache = internalMutation({
	args: {
		planId: v.id("shlokaPlans"),
		revisionIndex: v.number(),
		sourceHash: v.optional(v.string()),
		summarizedVideoPrompt: v.optional(v.string()),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		const plan = await ctx.db.get(args.planId);
		const revision = plan?.revisions?.[args.revisionIndex];
		if (!plan?.revisions || !revision) {
			return null;
		}
		if (
			revision.videoPromptSourceHash === args.sourceHash &&
			revision.summarizedVideoPrompt === args.summarizedVideoPrompt
		) {
			return null;
		}
		const revisions = replaceRevision(plan.revisions, args.revisionIndex, {
			...revision,
			videoPromptSourceHash: args.sourceHash,
			summarizedVideoPrompt: args.summarizedVideoPrompt,
		});
		await ctx.db.patch(args.planId, { revisions, updatedAt: Date.now() });
		return null;
	},
});

export const appendPlanVideoOutput = internalMutation({
	args: {
		planId: v.id("shlokaPlans"),
		videoId: v.id("galleryVideos"),
		warnings: v.optional(v.array(v.string())),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		const plan = await ctx.db.get(args.planId);
		if (!plan) {
			throw new Error("Plan not found.");
		}
		const now = Date.now();
		await ctx.db.patch(args.planId, {
			videoOutputIds: uniqueIds([...(plan.videoOutputIds ?? []), args.videoId]),
			warnings: args.warnings,
			updatedAt: now,
		});
		await ctx.db.patch(plan.runId, {
			status: "completed",
			lastError: undefined,
			updatedAt: now,
		});
		return null;
	},
});

export const failPlanVideoGeneration = internalMutation({
	args: {
		planId: v.id("shlokaPlans"),
		message: v.string(),
		/** Run status to return to. In-progress statuses are ignored. */
		restoreRunStatus: v.optional(runStatusValidator),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		const plan = await ctx.db.get(args.planId);
		if (!plan) {
			return null;
		}
		const now = Date.now();
		await ctx.db.patch(args.planId, {
			lastError: args.message,
			updatedAt: now,
		});
		const inProgress =
			args.restoreRunStatus === "planning" ||
			args.restoreRunStatus === "image_generating" ||
			args.restoreRunStatus === "video_generating";
		const restoreRunStatus =
			args.restoreRunStatus && !inProgress
				? args.restoreRunStatus
				: (plan.videoOutputIds?.length ?? 0) > 0
					? "completed"
					: "plan_ready";
		await ctx.db.patch(plan.runId, {
			status: restoreRunStatus,
			lastError: args.message,
			updatedAt: now,
		});
		return null;
	},
});

// ── Model studio runs ───────────────────────────────────────────────────

export const setModelStudioStatus = internalMutation({
	args: {
		runId: v.id("modelStudioRuns"),
		status: modelStudioStatusValidator,
		lastError: v.optional(v.string()),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		const run = await ctx.db.get(args.runId);
		if (!run) {
			throw new Error("Model studio run not found.");
		}
		await ctx.db.patch(args.runId, {
			status: args.status,
			lastError: args.lastError,
			updatedAt: Date.now(),
		});
		return null;
	},
});

export const setModelStudioTitle = internalMutation({
	args: {
		runId: v.id("modelStudioRuns"),
		title: v.string(),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		const run = await ctx.db.get(args.runId);
		if (!run) {
			throw new Error("Run not found.");
		}
		const trimmed = args.title.trim();
		if (!trimmed) {
			return null;
		}
		await ctx.db.patch(args.runId, {
			title: trimmed.slice(0, 90),
			updatedAt: Date.now(),
		});
		return null;
	},
});

export const appendModelStudioVideoOutput = internalMutation({
	args: {
		runId: v.id("modelStudioRuns"),
		videoId: v.id("galleryVideos"),
		warnings: v.optional(v.array(v.string())),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		const run = await ctx.db.get(args.runId);
		if (!run) {
			throw new Error("Model studio run not found.");
		}
		await ctx.db.patch(args.runId, {
			videoOutputIds: uniqueIds([
				...(run.videoOutputIds ?? []),
				args.videoId,
			]),
			status: "completed",
			warnings: args.warnings,
			lastError: undefined,
			updatedAt: Date.now(),
		});
		return null;
	},
});

// ── Gallery inserts ─────────────────────────────────────────────────────

export const insertGalleryImage = internalMutation({
	args: {
		runId: v.optional(v.id("generationRuns")),
		modelStudioRunId: v.optional(v.id("modelStudioRuns")),
		audioRunId: v.optional(v.id("audioRuns")),
		objectKey: v.string(),
		meta: mediaMetaValidator,
		source: galleryImageSourceValidator,
		revisedImagePrompt: v.optional(v.string()),
		setAsFirstFrame: v.optional(v.boolean()),
		attachToRun: v.optional(v.boolean()),
		warnings: v.optional(v.array(v.string())),
		timeTakenMs: v.optional(v.number()),
	},
	returns: v.id("galleryImages"),
	handler: async (ctx, args) => {
		const imageId = await ctx.db.insert("galleryImages", {
			objectKey: args.objectKey,
			meta: args.meta,
			source: args.source,
			revisedImagePrompt: args.revisedImagePrompt,
			timeTakenMs: args.timeTakenMs,
			createdAt: Date.now(),
		});

		if (args.audioRunId !== undefined && args.attachToRun !== false) {
			const audioRun = await ctx.db.get(args.audioRunId);
			if (!audioRun) {
				throw new Error("Run not found.");
			}
			await ctx.db.patch(audioRun._id, {
				referenceImageIds: uniqueIds([
					...(audioRun.referenceImageIds ?? []),
					imageId,
				]),
				updatedAt: Date.now(),
			});
		} else if (args.modelStudioRunId !== undefined && args.attachToRun !== false) {
			const modelRun = await ctx.db.get(args.modelStudioRunId);
			if (!modelRun) {
				throw new Error("Run not found.");
			}
			await ctx.db.patch(modelRun._id, {
				attachedImageIds: uniqueIds([
					...(modelRun.attachedImageIds ?? []),
					imageId,
				]),
				firstFrameImageId: args.setAsFirstFrame
					? imageId
					: modelRun.firstFrameImageId,
				warnings: args.warnings,
				lastError: undefined,
				updatedAt: Date.now(),
			});
		} else if (args.runId !== undefined && args.attachToRun !== false) {
			const run = await ctx.db.get(args.runId);
			if (!run) {
				throw new Error("Run not found.");
			}
			await ctx.db.patch(run._id, {
				status: "image_ready",
				attachedImageIds: uniqueIds([
					...(run.attachedImageIds ?? []),
					imageId,
				]),
				firstFrameImageId: args.setAsFirstFrame
					? imageId
					: run.firstFrameImageId,
				warnings: args.warnings,
				lastError: undefined,
				updatedAt: Date.now(),
			});
		}
		return imageId;
	},
});

export const insertGalleryVideo = internalMutation({
	args: {
		runId: v.optional(v.id("generationRuns")),
		planId: v.optional(v.id("shlokaPlans")),
		planRevisionIndex: v.optional(v.number()),
		modelStudioRunId: v.optional(v.id("modelStudioRuns")),
		video: galleryVideoInsertValidator,
		warnings: v.optional(v.array(v.string())),
	},
	returns: v.id("galleryVideos"),
	handler: async (ctx, args) => {
		// Idempotency: a retried finalize (webhook or poll) must not create a duplicate gallery row.
		if (args.video.openRouterJobId) {
			const existing = await ctx.db
				.query("galleryVideos")
				.filter((q) =>
					q.eq(q.field("openRouterJobId"), args.video.openRouterJobId),
				)
				.first();
			if (existing) {
				// Ensure the link exists if this is a retry that previously inserted but failed to link.
				if (args.planId) {
					const plan = await ctx.db.get(args.planId);
					if (
						plan &&
						!(plan.videoOutputIds ?? []).includes(existing._id)
					) {
						const now = Date.now();
						await ctx.db.patch(plan._id, {
							videoOutputIds: uniqueIds([
								...(plan.videoOutputIds ?? []),
								existing._id,
							]),
							warnings: args.warnings,
							updatedAt: now,
						});
						const run = await ctx.db.get(plan.runId);
						if (run) {
							await ctx.db.patch(run._id, {
								status: "completed",
								lastError: undefined,
								updatedAt: now,
							});
						}
					}
				}
				if (args.modelStudioRunId) {
					const run = await ctx.db.get(args.modelStudioRunId);
					if (run && !(run.videoOutputIds ?? []).includes(existing._id)) {
						await ctx.db.patch(run._id, {
							videoOutputIds: uniqueIds([
								...(run.videoOutputIds ?? []),
								existing._id,
							]),
							status: "completed",
							warnings: args.warnings,
							lastError: undefined,
							updatedAt: Date.now(),
						});
					}
				}
				return existing._id;
			}
		}

		const videoId = await ctx.db.insert("galleryVideos", {
			objectKey: args.video.objectKey,
			meta: args.video.meta,
			openRouterJobId: args.video.openRouterJobId,
			openRouterGenerationId: args.video.openRouterGenerationId,
			provider: args.video.provider,
			providerModelId: args.video.providerModelId,
			actualCostUsd: args.video.actualCostUsd,
			timeTakenMs: args.video.timeTakenMs,
			videoParams: args.video.videoParams,
			videoPrompt: args.video.videoPrompt,
			warnings: args.video.warnings,
			sourceRunId: args.runId,
			planRevisionIndex: args.planRevisionIndex,
			createdAt: args.video.createdAt,
		});

		// Atomic link: gallery row + plan/run list in same transaction (no scheduler window).
		if (args.planId) {
			const plan = await ctx.db.get(args.planId);
			if (!plan) {
				throw new Error("Plan not found for video link.");
			}
			const now = Date.now();
			await ctx.db.patch(plan._id, {
				videoOutputIds: uniqueIds([
					...(plan.videoOutputIds ?? []),
					videoId,
				]),
				warnings: args.warnings,
				updatedAt: now,
			});
			const run = await ctx.db.get(plan.runId);
			if (run) {
				await ctx.db.patch(run._id, {
					status: "completed",
					lastError: undefined,
					updatedAt: now,
				});
			}
		} else if (args.modelStudioRunId !== undefined) {
			const run = await ctx.db.get(args.modelStudioRunId);
			if (!run) {
				throw new Error("Model studio run not found for video link.");
			}
			await ctx.db.patch(run._id, {
				videoOutputIds: uniqueIds([
					...(run.videoOutputIds ?? []),
					videoId,
				]),
				status: "completed",
				warnings: args.warnings,
				lastError: undefined,
				updatedAt: Date.now(),
			});
		}
		return videoId;
	},
});

// ── Catalog cache ───────────────────────────────────────────────────────

export const setCatalogCache = internalMutation({
	args: {
		payload: v.string(),
		fetchedAt: v.number(),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		const existing = await ctx.db.query("catalogCache").first();
		if (existing) {
			await ctx.db.patch(existing._id, {
				key: VIDEO_CATALOG_CACHE_KEY,
				payload: args.payload,
				fetchedAt: args.fetchedAt,
			});
		} else {
			await ctx.db.insert("catalogCache", {
				key: VIDEO_CATALOG_CACHE_KEY,
				payload: args.payload,
				fetchedAt: args.fetchedAt,
			});
		}
		return null;
	},
});

// ── Wipe ────────────────────────────────────────────────────────────────

export const wipeAllStudioData = internalMutation({
	args: {},
	returns: v.object({
		runsDeleted: v.number(),
		filesDeleted: v.number(),
		cachesDeleted: v.number(),
		jobsDeleted: v.number(),
	}),
	handler: async (ctx) => {
		const keysToDelete: string[] = [];

		const images = await ctx.db.query("galleryImages").collect();
		for (const image of images) {
			keysToDelete.push(image.objectKey);
			await ctx.db.delete(image._id);
		}
		const videos = await ctx.db.query("galleryVideos").collect();
		for (const video of videos) {
			keysToDelete.push(video.objectKey);
			await ctx.db.delete(video._id);
		}

		const audios = await ctx.db.query("galleryAudios").collect();
		for (const audio of audios) {
			keysToDelete.push(audio.objectKey);
			await ctx.db.delete(audio._id);
		}

		const audioRuns = await ctx.db.query("audioRuns").collect();
		for (const run of audioRuns) {
			await ctx.db.delete(run._id);
		}

		const plans = await ctx.db.query("shlokaPlans").collect();
		for (const plan of plans) {
			await ctx.db.delete(plan._id);
		}

		const modelRuns = await ctx.db.query("modelStudioRuns").collect();
		for (const run of modelRuns) {
			await ctx.db.delete(run._id);
		}

		const runs = await ctx.db.query("generationRuns").collect();
		for (const run of runs) {
			await ctx.db.delete(run._id);
		}

		const videoJobs = await ctx.db.query("openRouterVideoJobs").collect();
		for (const job of videoJobs) {
			await ctx.db.delete(job._id);
		}

		await scheduleObjectDeletes(ctx, keysToDelete);

		const caches = await ctx.db.query("catalogCache").collect();
		for (const cache of caches) {
			await ctx.db.delete(cache._id);
		}

		const templates = await ctx.db.query("systemPromptTemplates").collect();
		for (const template of templates) {
			await ctx.db.delete(template._id);
		}

		return {
			runsDeleted:
				runs.length + modelRuns.length + plans.length + audioRuns.length,
			filesDeleted: keysToDelete.length,
			cachesDeleted: caches.length,
			jobsDeleted: videoJobs.length,
		};
	},
});

