"use node";

import { randomUUID } from "node:crypto";
import { generateImage, generateText, type ModelMessage, Output } from "ai";
import type { FunctionReturnType } from "convex/server";
import { v } from "convex/values";
import Handlebars from "handlebars";
import { internal } from "../_generated/api";
import { action, internalAction, type ActionCtx } from "../_generated/server";
import type { Doc, Id } from "../_generated/dataModel";
import { requireAdmin } from "../lib/auth";
import { VIDEO_WEBHOOK_PATH } from "../lib/gatewayWebhook";
import {
	type CachedVideoModelPricing,
	type GatewayVideoPricing,
	LLM_NO_REASONING_LEVEL,
	LLM_REASONING_LEVEL,
	MODEL_CAPABILITY_PROFILES,
	PLANNER_MODEL_ID,
	POLL_RETRY_EVENT_MS,
	TITLE_MODEL_ID,
	VIDEO_MODEL_IDS,
	VIDEO_POLLING_INTERVAL,
	VIDEO_WEBHOOK_FALLBACK_POLL_MS,
	type VideoModelId,
	isVideoModelId,
} from "../lib/modelCatalog";
import { gatewayLanguageModel, getOpenAIProvider } from "../lib/providers";
import {
	checkVideoJob,
	downloadVideoOutput,
	fetchGatewayGenerationCostUsd,
	fetchGatewayVideoModels,
	isPermanentVideoStatusError,
	startVideoJob,
	type VideoJobCheck,
	type VideoJobRef,
} from "../lib/videoProviders";
import { USER_BASE_PROMPT_TEMPLATE } from "../lib/prompts/user_base_prompt";
import {
	imageConfigSchema,
	normalPlannerOutputSchema,
	normalizePersistedPlanConfig,
	snapDurationToSupported,
	videoParamsSchema,
	type ImageConfig,
	type LastModelParamsUsed,
	type NormalPlannerOutput,
	type VideoParams,
} from "../lib/schemas";
import {
	assertCanAddRevision,
	buildRevisionUserMessage,
	cleanRevisionPrompt,
	requireRevision,
	revisionChain,
} from "../lib/revisions";
import { buildShlokaPlannerSystemPrompt } from "../lib/plannerPrompt";
import {
	buildVideoPromptFromScenes,
	hashVideoPromptSource,
	normalizeVideoScenes,
	videoScenesToMarkdown,
} from "../lib/videoPlanMarkdown";
import {
	type AdaptedVideoRequest,
	adaptVideoRequest,
	klingModeForModel,
	resolveVideoRoute,
	VERCEL_AI_GATEWAY_PROVIDER,
} from "../lib/videoAdapters";
import {
	buildStudioObjectKey,
	createPresignedGetUrl,
	putObjectBytes,
} from "../lib/r2";

const renderPlannerPrompt = Handlebars.compile(USER_BASE_PROMPT_TEMPLATE, {
	noEscape: true,
	strict: true,
});

function buildPlannerPrompt(args: {
	shlokaText: string;
	customInstructions?: string;
	durationSeconds?: number;
	generateDuration?: boolean;
	maxDurationSeconds?: number;
	maxPromptChars?: number;
	aspectRatio?: string;
	generateAudio?: boolean;
}) {
	const customInstructions = args.customInstructions?.trim();
	const generateDuration = args.generateDuration === true;
	return renderPlannerPrompt({
		shlokaText: args.shlokaText.trim(),
		customInstructions: customInstructions || undefined,
		aspectRatio: args.aspectRatio,
		generateDuration,
		maxDurationSeconds: generateDuration ? args.maxDurationSeconds : undefined,
		durationSeconds: generateDuration ? undefined : args.durationSeconds,
		maxPromptChars: args.maxPromptChars,
		generateAudio: args.generateAudio === true,
	}).trim();
}

function planBudgetFromConfig(config: {
	modelId: string;
	aspectRatio: string;
	resolution: string;
	durationSeconds: number;
	generateAudio?: boolean;
	generateDuration?: boolean;
	negativePrompt?: string;
	cfgScale?: number;
}): { budget: LastModelParamsUsed; modelId: VideoModelId } {
	if (!isVideoModelId(config.modelId)) {
		throw new Error("Select a supported video model.");
	}
	const profile = MODEL_CAPABILITY_PROFILES[config.modelId];
	return {
		modelId: config.modelId,
		budget: {
			modelId: config.modelId,
			aspectRatio: config.aspectRatio,
			resolution: config.resolution,
			durationSeconds: config.durationSeconds,
			generateAudio: profile.audioAlwaysOn ? true : config.generateAudio,
			generateDuration: config.generateDuration,
			negativePrompt: config.negativePrompt,
			cfgScale: config.cfgScale,
			maxPromptChars: profile.maxPromptChars,
		},
	};
}

import { summarizePromptToLimit } from "../lib/promptSummarizer";

/**
 * Resolve the prompt that should be sent to the video provider.
 * Uses cached summary when hash matches; otherwise summarizes if over limit.
 */
async function resolveProviderVideoPrompt(
	ctx: ActionCtx,
	args: {
		planId: Id<"shlokaPlans">;
		revisionIndex: number;
		fullPrompt: string;
		maxPromptChars: number;
		cachedSummary?: string;
		cachedHash?: string;
	},
): Promise<{ prompt: string; usedSummary: boolean }> {
	const full = args.fullPrompt.trim();
	const sourceHash = hashVideoPromptSource(full);
	if (full.length <= args.maxPromptChars) {
		await ctx.runMutation(internal.studio.internal.setPlanPromptSummaryCache, {
			planId: args.planId,
			revisionIndex: args.revisionIndex,
		});
		return { prompt: full, usedSummary: false };
	}

	if (
		args.cachedSummary?.trim() &&
		args.cachedHash === sourceHash &&
		args.cachedSummary.trim().length <= args.maxPromptChars
	) {
		return { prompt: args.cachedSummary.trim(), usedSummary: true };
	}

	const summarized = await summarizePromptToLimit(
		full,
		args.maxPromptChars,
	);
	await ctx.runMutation(internal.studio.internal.setPlanPromptSummaryCache, {
		planId: args.planId,
		revisionIndex: args.revisionIndex,
		sourceHash,
		summarizedVideoPrompt: summarized,
	});
	return { prompt: summarized, usedSummary: true };
}

function warningMessages(
	warnings: Array<{ message?: string; feature?: string; details?: string }>,
) {
	return warnings
		.map((warning) => warning.message ?? warning.details ?? warning.feature)
		.filter((value): value is string => Boolean(value));
}

async function storeBytes(args: {
	kind: "images" | "videos" | "frames";
	bytes: Uint8Array;
	mimeType: string;
	mediaId?: string;
}) {
	const objectKey = buildStudioObjectKey({
		kind: args.kind,
		mimeType: args.mimeType,
		mediaId: args.mediaId,
	});
	await putObjectBytes({
		objectKey,
		bytes: args.bytes,
		mimeType: args.mimeType,
	});
	return objectKey;
}

async function signedReadUrl(objectKey: string) {
	return await createPresignedGetUrl({ objectKey });
}

// ── Async video jobs (webhook + polling fallback) ───────────────────────

type VideoJobTarget = {
	runId?: Id<"generationRuns">;
	planId?: Id<"shlokaPlans">;
	planRevisionIndex?: number;
	modelStudioRunId?: Id<"modelStudioRuns">;
};

type VideoJobRecord = Doc<"openRouterVideoJobs">;

/** What a generate action reports back: the clip is stored, or still rendering. */
const videoGenerationResultValidator = v.union(
	v.literal("completed"),
	v.literal("generating"),
);
type VideoGenerationResult = "completed" | "generating";

const TERMINAL_VIDEO_JOB_STATUSES = new Set([
	"completed",
	"failed",
	"cancelled",
	"expired",
]);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * URL the Gateway POSTs to when a job finishes. Built from the deployment's
 * public site URL; undefined (→ polling only) when there is none or it is a
 * local backend the Gateway cannot reach.
 */
function videoWebhookUrl(): string | undefined {
	// System env var set by Convex on every deployment (not part of `env`'s type).
	const site = process.env.CONVEX_SITE_URL?.trim().replace(/\/+$/, "");
	if (!site) {
		return undefined;
	}
	try {
		const { hostname, protocol } = new URL(site);
		if (
			protocol !== "https:" ||
			hostname === "localhost" ||
			hostname === "127.0.0.1" ||
			hostname === "0.0.0.0" ||
			hostname.endsWith(".local")
		) {
			return undefined;
		}
	} catch {
		return undefined;
	}
	return `${site}${VIDEO_WEBHOOK_PATH}`;
}

async function loadVideoJob(
	ctx: ActionCtx,
	jobRecordId: Id<"openRouterVideoJobs">,
): Promise<VideoJobRecord | null> {
	return (await ctx.runQuery(internal.studio.queries.getVideoJobDoc, {
		jobRecordId,
	})) as VideoJobRecord | null;
}

/** Null for jobs submitted before the Gateway migration (no provider reference). */
function videoJobRef(record: VideoJobRecord): VideoJobRef | null {
	if (
		record.provider !== VERCEL_AI_GATEWAY_PROVIDER ||
		!record.providerModelId ||
		!record.operationJson
	) {
		return null;
	}
	return {
		provider: record.provider,
		providerModelId: record.providerModelId,
		operationJson: record.operationJson,
	};
}

/**
 * Safety-net delay for non-webhook polls: sits just past Convex's 10-minute
 * Node action limit so if a polling action crashes or times out mid-loop,
 * its pre-armed successor takes over automatically. Normally replaced with
 * an immediate continuation when the 8-minute loop finishes cleanly.
 */
const POLL_SAFETY_NET_DELAY_MS = POLL_RETRY_EVENT_MS + 2.5 * 60 * 1000;
/** Max wall-clock age for a pending video job before timing it out. */
const VIDEO_JOB_MAX_AGE_MS = 60 * 60 * 1000;
/** Consecutive transient status-check errors before failing the job. */
const MAX_VIDEO_POLL_ERRORS = 10;
/** Download / R2 store attempts before failing a completed video job. */
const MAX_FINALIZE_ATTEMPTS = 3;
/** Wait before retrying a transient download / R2 store error. */
const VIDEO_FINALIZE_RETRY_DELAY_MS = 15 * 1000;

/** Start a provider job and atomically persist its record + initial poll. */
async function submitVideoJob(
	ctx: ActionCtx,
	args: {
		request: AdaptedVideoRequest;
		target: VideoJobTarget;
		restoreRunStatus?:
			| "draft"
			| "plan_ready"
			| "image_ready"
			| "completed"
			| "failed";
		videoParams: VideoParams;
		videoPrompt?: string;
		warnings: string[];
	},
): Promise<{ jobRecordId: Id<"openRouterVideoJobs">; usesWebhook: boolean }> {
	const started = await startVideoJob(args.request, {
		webhookUrl: videoWebhookUrl(),
	});
	const usesWebhook = Boolean(started.webhookSigningSecret);
	const warnings = [...args.warnings, ...started.warnings];
	const jobRecordId = await ctx.runMutation(
		internal.studio.internal.createVideoJobRecord,
		{
			jobId: started.jobId,
			status:
				started.providerStatus === "running" ||
				started.providerStatus === "in_progress"
					? "in_progress"
					: "pending",
			provider: started.provider,
			providerModelId: started.providerModelId,
			operationJson: started.operationJson,
			webhookSigningSecret: started.webhookSigningSecret,
			restoreRunStatus: args.restoreRunStatus,
			initialPollDelayMs: usesWebhook
				? VIDEO_WEBHOOK_FALLBACK_POLL_MS
				: POLL_SAFETY_NET_DELAY_MS,
			runId: args.target.runId,
			planId: args.target.planId,
			planRevisionIndex: args.target.planRevisionIndex,
			modelStudioRunId: args.target.modelStudioRunId,
			videoParams: args.videoParams,
			videoPrompt: args.videoPrompt,
			warnings: warnings.length > 0 ? warnings : undefined,
		},
	);
	return {
		jobRecordId,
		usesWebhook,
	};
}

/** Atomically fail the job record, clear its secret, and update its owning run. */
async function failVideoJob(
	ctx: ActionCtx,
	args: {
		jobRecordId: Id<"openRouterVideoJobs">;
		message: string;
	},
): Promise<void> {
	await ctx.runMutation(internal.studio.internal.failVideoJobRecord, {
		jobRecordId: args.jobRecordId,
		message: args.message,
	});
}

/**
 * Download a finished job, store it in R2, and atomically commit the gallery
 * row + plan/run link + job completion. Guarded by an owner-tokenized lease
 * so concurrent workers never double-store, and transient download/R2 errors
 * release the lease for a few retries instead of losing a paid clip.
 */
async function finalizeVideoJob(
	ctx: ActionCtx,
	record: VideoJobRecord,
	check: Extract<VideoJobCheck, { status: "completed" }>,
): Promise<"finished" | "busy" | "retry"> {
	const token = randomUUID();
	const claim: "claimed" | "busy" | "done" = await ctx.runMutation(
		internal.studio.internal.claimVideoJobCompletion,
		{ jobRecordId: record._id, token },
	);
	if (claim === "done") return "finished";
	if (claim === "busy") return "busy";
	try {
		const downloaded = await downloadVideoOutput(check.output);
		const objectKey = await storeBytes({
			kind: "videos",
			bytes: downloaded.bytes,
			mimeType: downloaded.mimeType,
		});
		// Gateway video status carries no cost; try a quick lookup now and let
		// `completeVideoJob` schedule a background backfill if billing lags.
		const actualCostUsd =
			check.costUsd ??
			(check.generationId
				? await fetchGatewayGenerationCostUsd(check.generationId, 2)
				: undefined);
		const merged = [...(record.warnings ?? []), ...check.warnings];
		const warnings = merged.length > 0 ? [...new Set(merged)] : undefined;
		await ctx.runMutation(internal.studio.internal.completeVideoJob, {
			jobRecordId: record._id,
			generationId: check.generationId,
			runId: record.runId,
			planId: record.planId,
			planRevisionIndex: record.planRevisionIndex,
			modelStudioRunId: record.modelStudioRunId,
			video: {
				objectKey,
				meta: {
					mimeType: downloaded.mimeType,
					durationSeconds: record.videoParams.durationSeconds,
					bytes: downloaded.bytes.byteLength,
				},
				openRouterJobId: record.jobId,
				openRouterGenerationId: check.generationId,
				provider: record.provider,
				providerModelId: record.providerModelId,
				actualCostUsd,
				// Job record is created right after submit — spans continuations.
				timeTakenMs: Date.now() - record.createdAt,
				videoParams: record.videoParams,
				videoPrompt: record.videoPrompt,
				warnings,
				createdAt: Date.now(),
			},
			warnings,
		});
		return "finished";
	} catch (error) {
		const message =
			error instanceof Error ? error.message : "Video generation failed.";
		const release: "retry" | "failed" | "ignored" = await ctx.runMutation(
			internal.studio.internal.releaseVideoJobFinalizing,
			{
				jobRecordId: record._id,
				token,
				errorMessage: message,
				maxAttempts: MAX_FINALIZE_ATTEMPTS,
				retryDelayMs: VIDEO_FINALIZE_RETRY_DELAY_MS,
			},
		);
		if (release === "retry") return "retry";
		if (release === "ignored") return "busy";
		return "finished";
	}
}

/**
 * Check a job until it finishes or `budgetMs` runs out (a budget of 0 is a
 * single check). Every round re-reads the record first, so a job finished
 * by the webhook stops the loop. Status-check errors propagate to the caller.
 */
async function pollVideoJob(
	ctx: ActionCtx,
	jobRecordId: Id<"openRouterVideoJobs">,
	options: { budgetMs: number; intervalMs: number },
): Promise<"finished" | "pending" | "busy" | "retry"> {
	const startedAt = Date.now();
	for (;;) {
		const record = await loadVideoJob(ctx, jobRecordId);
		if (!record || TERMINAL_VIDEO_JOB_STATUSES.has(record.status)) {
			return "finished";
		}
		const ref = videoJobRef(record);
		if (!ref) {
			await failVideoJob(ctx, {
				jobRecordId,
				message:
					"This job was started on the previous video provider and can no longer be resumed. Generate the video again.",
			});
			return "finished";
		}
		const check = await checkVideoJob(ref);
		if (check.status === "failed") {
			await failVideoJob(ctx, { jobRecordId, message: check.error });
			return "finished";
		}
		if (check.status === "completed") {
			return await finalizeVideoJob(ctx, record, check);
		}
		if (Date.now() - record.createdAt >= VIDEO_JOB_MAX_AGE_MS) {
			await failVideoJob(ctx, {
				jobRecordId,
				message:
					"Video generation timed out after waiting over an hour. Generate the video again.",
			});
			return "finished";
		}
		if ((record.consecutivePollErrors ?? 0) > 0) {
			await ctx.runMutation(internal.studio.internal.clearVideoPollErrors, {
				jobRecordId,
			});
		}
		if (Date.now() - startedAt + options.intervalMs >= options.budgetMs) {
			return "pending";
		}
		await sleep(options.intervalMs);
	}
}

/**
 * After submit: with a webhook, return immediately (`createVideoJobRecord`
 * already scheduled the fallback check atomically); without one, poll for
 * one action budget and hand any remainder to a continuation. Throws if the
 * job failed in this action.
 */
async function driveSubmittedVideoJob(
	ctx: ActionCtx,
	submitted: { jobRecordId: Id<"openRouterVideoJobs">; usesWebhook: boolean },
): Promise<VideoGenerationResult> {
	if (submitted.usesWebhook) {
		return "generating";
	}
	const outcome = await pollVideoJob(ctx, submitted.jobRecordId, {
		budgetMs: POLL_RETRY_EVENT_MS,
		intervalMs: VIDEO_POLLING_INTERVAL,
	});
	if (outcome === "retry") {
		return "generating";
	}
	if (outcome !== "finished") {
		// Still rendering (or another worker holds it) and this action is at its
		// poll budget — replace the safety-net poll with the next scheduled run.
		await ctx.runMutation(internal.studio.internal.armNextVideoPoll, {
			jobRecordId: submitted.jobRecordId,
			delayMs: outcome === "busy" ? VIDEO_WEBHOOK_FALLBACK_POLL_MS : 0,
			resetPollErrors: outcome === "pending",
		});
		return "generating";
	}
	const record = await loadVideoJob(ctx, submitted.jobRecordId);
	if (record?.status === "completed") {
		return "completed";
	}
	throw new Error(record?.errorMessage ?? "Video generation failed.");
}

/**
 * Drive a freshly submitted job from the generate action. A transient
 * status-check error does not fail the (already paid) job: it is handed to
 * the fallback poller. Permanent status errors and real job failures report
 * failure to the caller immediately.
 */
async function settleSubmittedVideoJob(
	ctx: ActionCtx,
	submitted: { jobRecordId: Id<"openRouterVideoJobs">; usesWebhook: boolean },
): Promise<VideoGenerationResult> {
	try {
		return await driveSubmittedVideoJob(ctx, submitted);
	} catch (error) {
		const record = await loadVideoJob(ctx, submitted.jobRecordId);
		if (record && !TERMINAL_VIDEO_JOB_STATUSES.has(record.status)) {
			const message =
				error instanceof Error ? error.message : "Video generation failed.";
			if (isPermanentVideoStatusError(error)) {
				await failVideoJob(ctx, {
					jobRecordId: submitted.jobRecordId,
					message,
				});
				throw error;
			}
			const outcome = await ctx.runMutation(
				internal.studio.internal.recordVideoPollError,
				{
					jobRecordId: submitted.jobRecordId,
					message,
					retryDelayMs: VIDEO_WEBHOOK_FALLBACK_POLL_MS,
					maxConsecutiveErrors: MAX_VIDEO_POLL_ERRORS,
					maxJobAgeMs: VIDEO_JOB_MAX_AGE_MS,
				},
			);
			if (outcome === "retry") {
				return "generating";
			}
		}
		throw error;
	}
}

const PLANNER_TIMEOUT_MS = 4 * 60 * 1000;

const IN_PROGRESS_RUN_STATUSES = new Set([
	"planning",
	"image_generating",
	"video_generating",
]);

/** Status to put back after a failed in-flight stage so the studio is usable. */
function restoredRunStatus(
	previous: string | undefined,
	planHasContent: boolean,
): "draft" | "plan_ready" | "image_ready" | "completed" | "failed" {
	if (
		previous === "draft" ||
		previous === "plan_ready" ||
		previous === "image_ready" ||
		previous === "completed" ||
		previous === "failed"
	) {
		if (!IN_PROGRESS_RUN_STATUSES.has(previous)) {
			return previous;
		}
	}
	return planHasContent ? "plan_ready" : "draft";
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s.`));
		}, ms);
	});
	return Promise.race([promise, timeout]).finally(() => {
		if (timer !== undefined) {
			clearTimeout(timer);
		}
	});
}

// ── Shloka planning ─────────────────────────────────────────────────────

type PlanRevision = NonNullable<Doc<"shlokaPlans">["revisions"]>[number];

type PlannerTurn =
	| { kind: "regenerate" }
	| { kind: "revise"; baseIndex: number; request: string };

/** A revision as the assistant turn the planner would have returned. */
function revisionAsPlannerOutput(revision: PlanRevision): NormalPlannerOutput {
	return {
		kind: "single-clip",
		expectedIdealVideoDuration: revision.expectedIdealVideoDuration ?? null,
		imagePrompt: revision.imagePrompt,
		videoScenes: normalizeVideoScenes(revision.videoScenes).map((scene) => ({
			...scene,
			audio: scene.audio ?? null,
		})),
		generalVideoInstructions: revision.generalVideoInstructions ?? "",
	};
}

/** Planner budget + prompt knobs derived from a plan's current config. */
function plannerSettings(videoParams: Doc<"shlokaPlans">["videoParams"]) {
	const normalized = isVideoModelId(videoParams.modelId)
		? videoParams
		: normalizePersistedPlanConfig(videoParams);
	const generateDuration = normalized.generateDuration === true;
	const { budget, modelId } = planBudgetFromConfig({
		...normalized,
		generateDuration,
	});
	const profile = MODEL_CAPABILITY_PROFILES[modelId];
	return {
		budget,
		modelId,
		generateDuration,
		maxDurationSeconds: Math.max(...profile.supportedDurations),
		// Audio planning only when the model can generate audio AND the user
		// turned it on for this plan.
		generateAudio:
			profile.audioAlwaysOn === true ||
			(Boolean(budget.generateAudio) && profile.supportsAudio),
	};
}

/** Restated constraints for a revise turn (mirrors the base prompt's block). */
function revisionConstraints(settings: ReturnType<typeof plannerSettings>) {
	const { budget } = settings;
	return [
		`Aspect ratio: ${budget.aspectRatio}`,
		settings.generateDuration
			? `Target video length: your choice, at most ${settings.maxDurationSeconds} seconds. Return it as expectedIdealVideoDuration and size the scene count to it.`
			: `Target video length: ${budget.durationSeconds} seconds. Set expectedIdealVideoDuration to null.`,
		`Provider video prompt character limit: ${budget.maxPromptChars}`,
		`Generate Audio Plans: ${settings.generateAudio ? "Yes" : "No"}`,
	];
}

/**
 * One planner turn. Regenerate starts a fresh conversation from the run's
 * current shloka, instructions, and template. Revise continues the
 * conversation that produced `baseIndex` (derived from the revision chain,
 * with edited content as the assistant turns) and appends the result.
 */
async function runPlannerTurn(
	ctx: ActionCtx,
	args: {
		runId: Id<"generationRuns">;
		planId: Id<"shlokaPlans">;
		turn: PlannerTurn;
	},
): Promise<void> {
	const run = await ctx.runQuery(internal.studio.queries.getRunDoc, {
		runId: args.runId,
	});
	if (!run) {
		throw new Error("Run not found.");
	}
	const plan = (await ctx.runQuery(internal.studio.queries.getPlanDoc, {
		planId: args.planId,
	})) as Doc<"shlokaPlans"> | null;
	if (!plan || plan.runId !== args.runId) {
		throw new Error("Plan not found for this run.");
	}
	const revisions = plan.revisions ?? [];
	const { turn } = args;
	if (turn.kind === "revise") {
		if (plan.status !== "ready") {
			throw new Error("Wait for the plan to finish before revising it.");
		}
		requireRevision(revisions, turn.baseIndex);
		assertCanAddRevision(revisions);
	} else {
		if (!run.shlokaText?.trim()) {
			throw new Error("Shloka text is required before planning.");
		}
		if (!run.plannerPromptSelection) {
			throw new Error("Select a system prompt template before planning.");
		}
	}
	// No idempotency short-circuit for regenerate: it is explicitly confirmed
	// in the UI, so an already-"ready" plan is always overwritten. The action
	// also re-establishes the "planning" status so progress UI updates.
	const previousRunStatus = run.status;
	const planHasContent = revisions.length > 0;

	await ctx.runMutation(internal.studio.internal.setPlanStatus, {
		planId: args.planId,
		status: "planning",
	});
	await ctx.runMutation(internal.studio.internal.setRunStatus, {
		runId: args.runId,
		status: "planning",
	});

	try {
		const settings = plannerSettings(plan.videoParams);
		const { budget, modelId, generateDuration } = settings;
		// Base (root) user turn for a config snapshot.
		const basePromptFor = (used: LastModelParamsUsed) => {
			const usedSettings = plannerSettings(used);
			return buildPlannerPrompt({
				shlokaText: run.shlokaText ?? "",
				customInstructions: run.customInstructions,
				generateDuration: usedSettings.generateDuration,
				maxDurationSeconds: usedSettings.maxDurationSeconds,
				durationSeconds: used.durationSeconds,
				maxPromptChars: used.maxPromptChars,
				aspectRatio: used.aspectRatio,
				generateAudio: usedSettings.generateAudio,
			});
		};

		let systemPrompt: string;
		let resolvedPrompt:
			| FunctionReturnType<
					typeof internal.studio.queries.resolvePlannerPromptSelectionForRun
			  >
			| undefined;
		let userMessage: string;
		const history: ModelMessage[] = [];
		if (turn.kind === "regenerate") {
			resolvedPrompt = await ctx.runQuery(
				internal.studio.queries.resolvePlannerPromptSelectionForRun,
				{ selection: run.plannerPromptSelection! },
			);
			systemPrompt = resolvedPrompt.content;
			userMessage = basePromptFor(budget);
		} else {
			// The conversation keeps the system prompt it started with.
			systemPrompt = plan.plannerSystemPrompt ?? "";
			for (const index of revisionChain(revisions, turn.baseIndex)) {
				const revision = revisions[index]!;
				history.push(
					{
						role: "user",
						// Migrated roots have no stored turn — re-render it.
						content:
							revision.userMessage ??
							basePromptFor(revision.lastModelParamsUsed),
					},
					{
						role: "assistant",
						content: JSON.stringify(revisionAsPlannerOutput(revision)),
					},
				);
			}
			userMessage = buildRevisionUserMessage({
				request: turn.request,
				subject: "plan",
				constraints: revisionConstraints(settings),
			});
		}

		const result = await withTimeout(
			generateText({
				model: gatewayLanguageModel(PLANNER_MODEL_ID),
				reasoning: LLM_REASONING_LEVEL,
				instructions: buildShlokaPlannerSystemPrompt({ stored: systemPrompt }),
				messages: [...history, { role: "user", content: userMessage }],
				output: Output.object({ schema: normalPlannerOutputSchema }),
			}),
			PLANNER_TIMEOUT_MS,
			turn.kind === "revise" ? "Plan revision" : "Plan generation",
		);
		const planOutput = result.output;
		const warnings = warningMessages(result.warnings ?? []);
		const videoScenes = normalizeVideoScenes(planOutput.videoScenes);

		let durationSeconds = budget.durationSeconds;
		let expectedIdealVideoDuration: number | undefined;
		if (generateDuration) {
			const chosen = planOutput.expectedIdealVideoDuration;
			if (chosen != null && Number.isFinite(chosen)) {
				durationSeconds = snapDurationToSupported(
					chosen,
					MODEL_CAPABILITY_PROFILES[modelId].supportedDurations,
				);
				expectedIdealVideoDuration = durationSeconds;
			} else {
				warnings.push(
					"Planner did not return a duration; using the stored clip length.",
				);
			}
		}

		await ctx.runMutation(internal.studio.internal.commitPlanRevision, {
			planId: args.planId,
			parentIndex: turn.kind === "revise" ? turn.baseIndex : undefined,
			revisionPrompt: turn.kind === "revise" ? turn.request : undefined,
			userMessage,
			imagePrompt: planOutput.imagePrompt,
			videoScenes,
			generalVideoInstructions: planOutput.generalVideoInstructions,
			expectedIdealVideoDuration,
			plannerModel: PLANNER_MODEL_ID,
			plannerReasoning: LLM_REASONING_LEVEL,
			plannerSystemPrompt: resolvedPrompt?.content,
			plannerSystemPromptTemplateId:
				resolvedPrompt?.source === "template"
					? resolvedPrompt.templateId
					: undefined,
			lastModelParamsUsed: {
				...budget,
				durationSeconds,
				generateDuration,
			},
			warnings: warnings.length > 0 ? warnings : undefined,
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : "Planning failed.";
		await ctx.runMutation(internal.studio.internal.setPlanStatus, {
			planId: args.planId,
			status: planHasContent ? "ready" : "draft",
			lastError: message,
		});
		await ctx.runMutation(internal.studio.internal.setRunStatus, {
			runId: args.runId,
			status: restoredRunStatus(previousRunStatus, planHasContent),
			lastError: message,
		});
		throw error;
	}
}

/** Generate / regenerate: replaces every revision with a fresh root. */
export const planShlokaRun = action({
	args: {
		runId: v.id("generationRuns"),
		planId: v.id("shlokaPlans"),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		await requireAdmin(ctx);
		await runPlannerTurn(ctx, { ...args, turn: { kind: "regenerate" } });
		return null;
	},
});

/** Revise `baseRevisionIndex` with a follow-up instruction; appends a revision. */
export const revisePlan = action({
	args: {
		runId: v.id("generationRuns"),
		planId: v.id("shlokaPlans"),
		baseRevisionIndex: v.number(),
		prompt: v.string(),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		await requireAdmin(ctx);
		await runPlannerTurn(ctx, {
			runId: args.runId,
			planId: args.planId,
			turn: {
				kind: "revise",
				baseIndex: args.baseRevisionIndex,
				request: cleanRevisionPrompt(args.prompt),
			},
		});
		return null;
	},
});

// ── Reference image (shloka run) ────────────────────────────────────────

export const generateReferenceImage = action({
	args: {
		runId: v.id("generationRuns"),
		/** Plan + revision whose image prompt is shown to the user. */
		planId: v.id("shlokaPlans"),
		revisionIndex: v.number(),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		await requireAdmin(ctx);
		const run = await ctx.runQuery(internal.studio.queries.getRunDoc, {
			runId: args.runId,
		});
		if (!run) {
			throw new Error("Run not found.");
		}
		const plan = (await ctx.runQuery(internal.studio.queries.getPlanDoc, {
			planId: args.planId,
		})) as Doc<"shlokaPlans"> | null;
		if (!plan || plan.runId !== args.runId) {
			throw new Error("Plan not found for this run.");
		}
		const imagePrompt = plan.revisions?.[args.revisionIndex]?.imagePrompt.trim();
		if (!imagePrompt) {
			throw new Error(
				"Generate the plan's reference-image prompt before generating an image.",
			);
		}

		const imageConfig = imageConfigSchema.parse({
			size: run.imageSize ?? "1024x1536",
			quality: run.imageQuality ?? "medium",
		});
		const previousRunStatus = run.status;

		await ctx.runMutation(internal.studio.internal.setRunStatus, {
			runId: args.runId,
			status: "image_generating",
		});

		try {
			const openai = getOpenAIProvider();
			const imageStartedAt = Date.now();
			const result = await generateImage({
				model: openai.image("gpt-image-2"),
				prompt: imagePrompt.trim(),
				size: imageConfig.size as ImageConfig["size"],
				providerOptions: {
					openai: {
						quality: imageConfig.quality,
					},
				},
			});
			const timeTakenMs = Date.now() - imageStartedAt;

			const image = result.image;
			const objectKey = await storeBytes({
				kind: "images",
				bytes: image.uint8Array,
				mimeType: image.mediaType,
			});
			const [width, height] = imageConfig.size.split("x").map(Number);
			const warnings = warningMessages(result.warnings ?? []);
			const openaiMeta = result.providerMetadata?.openai as
				| { revisedPrompt?: string }
				| undefined;

			await ctx.runMutation(internal.studio.internal.insertGalleryImage, {
				runId: args.runId,
				objectKey,
				meta: {
					mimeType: image.mediaType,
					width,
					height,
					bytes: image.uint8Array.byteLength,
				},
				source: "generated",
				revisedImagePrompt: openaiMeta?.revisedPrompt,
				setAsFirstFrame: false,
				warnings: warnings.length > 0 ? warnings : undefined,
				timeTakenMs,
			});
		} catch (error) {
			const message =
				error instanceof Error ? error.message : "Image generation failed.";
			await ctx.runMutation(internal.studio.internal.setRunStatus, {
				runId: args.runId,
				status: restoredRunStatus(
					previousRunStatus,
					Boolean(imagePrompt),
				),
				lastError: message,
			});
			throw error;
		}

		return null;
	},
});

// ── Video generation (shloka plan) ──────────────────────────────────────

export const generateVideoForRun = action({
	args: {
		runId: v.id("generationRuns"),
		planId: v.id("shlokaPlans"),
		/** Revision the user confirmed in the Generate dialog. */
		revisionIndex: v.number(),
	},
	returns: videoGenerationResultValidator,
	handler: async (ctx, args) => {
		await requireAdmin(ctx);
		const run = await ctx.runQuery(internal.studio.queries.getRunDoc, {
			runId: args.runId,
		});
		if (!run) {
			throw new Error("Run not found.");
		}
		const plan = (await ctx.runQuery(internal.studio.queries.getPlanDoc, {
			planId: args.planId,
		})) as Doc<"shlokaPlans"> | null;
		if (!plan || plan.runId !== args.runId) {
			throw new Error("Plan not found for this run.");
		}
		if (plan.status !== "ready" || !plan.revisions?.length) {
			throw new Error("Generate the plan before generating a video.");
		}
		const revision = requireRevision(plan.revisions, args.revisionIndex);
		// ★ Generation uses the revision's config snapshot from planning time —
		// NOT the user's current edits (those apply on the next revise/regenerate).
		const used = revision.lastModelParamsUsed;
		if (!isVideoModelId(used.modelId)) {
			throw new Error(
				"This plan was generated for a model that is no longer offered. Regenerate the plan with a supported model first.",
			);
		}
		const profile = MODEL_CAPABILITY_PROFILES[used.modelId];

		type RefImage = {
			id: string;
			objectKey: string;
		};
		const images = (run.images ?? []) as RefImage[];
		const first = images.find(
			(image: RefImage) => image.id === run.firstFrameImageId,
		);
		const last = images.find(
			(image: RefImage) => image.id === run.lastFrameImageId,
		);
		const extraIds = (run.extraReferenceImageIds ?? []) as string[];
		const imagesById = new Map(images.map((image: RefImage) => [image.id, image]));
		const extras = extraIds
			.filter((id: string) => id !== first?.id && id !== last?.id)
			.map((id: string) => imagesById.get(id))
			.filter((image): image is RefImage => Boolean(image));

		if (profile.requiresFirstFrame && !first) {
			throw new Error("This model requires a first-frame reference image.");
		}

		const parsedParams = videoParamsSchema.parse({
			modelId: used.modelId,
			aspectRatio: used.aspectRatio,
			resolution: used.resolution,
			durationSeconds: used.durationSeconds,
			generateAudio: used.generateAudio,
			negativePrompt: used.negativePrompt,
			cfgScale: used.cfgScale,
		});

		const fullPrompt = buildVideoPromptFromScenes(
			revision.videoScenes,
			revision.generalVideoInstructions,
		);
		const resolved = await resolveProviderVideoPrompt(ctx, {
			planId: args.planId,
			revisionIndex: args.revisionIndex,
			fullPrompt,
			maxPromptChars: used.maxPromptChars,
			cachedSummary: revision.summarizedVideoPrompt,
			cachedHash: revision.videoPromptSourceHash,
		});

		const firstUrl = first ? await signedReadUrl(first.objectKey) : null;
		const lastUrl = last ? await signedReadUrl(last.objectKey) : null;
		const referenceUrls = await Promise.all(
			extras.map(async (image: RefImage) => signedReadUrl(image.objectKey)),
		);

		const adapted = adaptVideoRequest({
			params: {
				...parsedParams,
				prompt: resolved.prompt,
			},
			fallbackPrompt: resolved.prompt,
			firstFrameUrl: firstUrl,
			lastFrameUrl: lastUrl,
			referenceUrls,
		});

		const previousRunStatus = run.status;
		await ctx.runMutation(internal.studio.internal.setRunStatus, {
			runId: args.runId,
			status: "video_generating",
		});

		const genWarnings = [
			...adapted.warnings,
			...(resolved.usedSummary
				? [
						`Provider prompt was summarized to fit ${used.maxPromptChars} characters.`,
					]
				: []),
		];
		const restoreStatus = restoredRunStatus(previousRunStatus, true);
		const failPlan = async (message: string) => {
			await ctx.runMutation(internal.studio.internal.failPlanVideoGeneration, {
				planId: args.planId,
				message,
				restoreRunStatus: restoreStatus,
			});
		};

		let submitted: Awaited<ReturnType<typeof submitVideoJob>>;
		try {
			submitted = await submitVideoJob(ctx, {
				request: adapted.request,
				target: {
					runId: args.runId,
					planId: args.planId,
					planRevisionIndex: args.revisionIndex,
				},
				restoreRunStatus: restoreStatus,
				videoParams: parsedParams,
				videoPrompt: videoScenesToMarkdown(
					normalizeVideoScenes(revision.videoScenes),
				),
				warnings: genWarnings,
			});
		} catch (error) {
			await failPlan(
				error instanceof Error ? error.message : "Video generation failed.",
			);
			throw error;
		}
		return await settleSubmittedVideoJob(ctx, submitted);
	},
});

/** Rebuild / refresh the Luna-compressed provider prompt for a plan revision. */
export const refreshPlanPromptSummary = internalAction({
	args: {
		planId: v.id("shlokaPlans"),
		revisionIndex: v.number(),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		const plan = (await ctx.runQuery(internal.studio.queries.getPlanDoc, {
			planId: args.planId,
		})) as Doc<"shlokaPlans"> | null;
		const revision = plan?.revisions?.[args.revisionIndex];
		if (!revision?.videoScenes.length) {
			return null;
		}
		await resolveProviderVideoPrompt(ctx, {
			planId: args.planId,
			revisionIndex: args.revisionIndex,
			fullPrompt: buildVideoPromptFromScenes(
				revision.videoScenes,
				revision.generalVideoInstructions,
			),
			maxPromptChars: revision.lastModelParamsUsed.maxPromptChars,
			cachedSummary: revision.summarizedVideoPrompt,
			cachedHash: revision.videoPromptSourceHash,
		});
		return null;
	},
});

// ── Model studio prompt summarizer (reuses luna compressor) ─────────────────

export const summarizeModelStudioPrompt = action({
	args: {
		prompt: v.string(),
		maxPromptChars: v.number(),
	},
	returns: v.object({
		summarized: v.string(),
		originalLength: v.number(),
		summarizedLength: v.number(),
	}),
	handler: async (ctx, args) => {
		await requireAdmin(ctx);
		const original = args.prompt.trim();
		if (!original) throw new Error("Prompt is empty.");
		if (!Number.isFinite(args.maxPromptChars) || args.maxPromptChars < 100) {
			throw new Error("Invalid character limit.");
		}
		if (original.length > 20_000) {
			throw new Error("Prompt is too long to summarize (max 20,000).");
		}
		const summarized = await summarizePromptToLimit(
			original,
			Math.floor(args.maxPromptChars),
		);
		return {
			summarized,
			originalLength: original.length,
			summarizedLength: summarized.length,
		};
	},
});

// ── Model studio (direct-to-API) ────────────────────────────────────────

export const generateModelStudioImage = action({
	args: {
		runId: v.id("modelStudioRuns"),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		await requireAdmin(ctx);
		const run = (await ctx.runQuery(
			internal.studio.queries.getModelStudioRunDoc,
			{ runId: args.runId },
		)) as Doc<"modelStudioRuns"> | null;
		if (!run) {
			throw new Error("Run not found.");
		}
		const imagePrompt =
			run.prompt?.trim() || run.videoParams?.prompt?.trim() || "";
		if (!imagePrompt) {
			throw new Error("A prompt is required before generating an image.");
		}

		const imageConfig = imageConfigSchema.parse({
			size: run.imageSize ?? "1024x1536",
			quality: run.imageQuality ?? "medium",
		});

		await ctx.runMutation(internal.studio.internal.setModelStudioStatus, {
			runId: args.runId,
			status: "generating",
		});

		try {
			const openai = getOpenAIProvider();
			const imageStartedAt = Date.now();
			const result = await generateImage({
				model: openai.image("gpt-image-2"),
				prompt: imagePrompt.trim(),
				size: imageConfig.size as ImageConfig["size"],
				providerOptions: {
					openai: {
						quality: imageConfig.quality,
					},
				},
			});
			const timeTakenMs = Date.now() - imageStartedAt;

			const image = result.image;
			const objectKey = await storeBytes({
				kind: "images",
				bytes: image.uint8Array,
				mimeType: image.mediaType,
			});
			const [width, height] = imageConfig.size.split("x").map(Number);
			const warnings = warningMessages(result.warnings ?? []);
			const openaiMeta = result.providerMetadata?.openai as
				| { revisedPrompt?: string }
				| undefined;

			await ctx.runMutation(internal.studio.internal.insertGalleryImage, {
				modelStudioRunId: args.runId,
				objectKey,
				meta: {
					mimeType: image.mediaType,
					width,
					height,
					bytes: image.uint8Array.byteLength,
				},
				source: "generated",
				revisedImagePrompt: openaiMeta?.revisedPrompt,
				setAsFirstFrame: false,
				warnings: warnings.length > 0 ? warnings : undefined,
				timeTakenMs,
			});
			await ctx.runMutation(internal.studio.internal.setModelStudioStatus, {
				runId: args.runId,
				status: "draft",
			});
		} catch (error) {
			const message =
				error instanceof Error ? error.message : "Image generation failed.";
			await ctx.runMutation(internal.studio.internal.setModelStudioStatus, {
				runId: args.runId,
				status: "failed",
				lastError: message,
			});
			throw error;
		}

		return null;
	},
});

export const generateModelStudioVideo = action({
	args: {
		runId: v.id("modelStudioRuns"),
	},
	returns: videoGenerationResultValidator,
	handler: async (ctx, args) => {
		await requireAdmin(ctx);
		const run = (await ctx.runQuery(
			internal.studio.queries.getModelStudioRunDoc,
			{ runId: args.runId },
		)) as Doc<"modelStudioRuns"> | null;
		if (!run) {
			throw new Error("Run not found.");
		}
		const modelId = run.selectedModelId ?? run.videoParams?.modelId;
		if (!modelId || !isVideoModelId(modelId)) {
			throw new Error("Select a supported video model.");
		}
		const prompt =
			run.prompt?.trim() || run.videoParams?.prompt?.trim() || "";
		if (!prompt) {
			throw new Error("A video prompt is required before generating.");
		}
		const profile = MODEL_CAPABILITY_PROFILES[modelId];

		type RefImage = {
			id: string;
			objectKey: string;
		};
		const images = ((await ctx.runQuery(
			internal.studio.queries.listModelStudioRunImages,
			{ runId: args.runId },
		)) ?? []) as RefImage[];
		const first = images.find((image) => image.id === run.firstFrameImageId);
		const last = images.find((image) => image.id === run.lastFrameImageId);
		const extraIds = (run.extraReferenceImageIds ?? []) as string[];
		const imagesById = new Map(images.map((image) => [image.id, image]));
		const extras = extraIds
			.filter((id) => id !== first?.id && id !== last?.id)
			.map((id) => imagesById.get(id))
			.filter((image): image is RefImage => Boolean(image));

		if (profile.requiresFirstFrame && !first) {
			throw new Error("This model requires a first-frame reference image.");
		}

		const parsedParams = videoParamsSchema.parse({
			...run.videoParams,
			modelId,
			prompt,
		});

		const firstUrl = first ? await signedReadUrl(first.objectKey) : null;
		const lastUrl = last ? await signedReadUrl(last.objectKey) : null;
		const referenceUrls = await Promise.all(
			extras.map(async (image) => signedReadUrl(image.objectKey)),
		);

		const adapted = adaptVideoRequest({
			params: parsedParams,
			fallbackPrompt: prompt,
			firstFrameUrl: firstUrl,
			lastFrameUrl: lastUrl,
			referenceUrls,
		});

		await ctx.runMutation(internal.studio.internal.setModelStudioStatus, {
			runId: args.runId,
			status: "generating",
		});
		const failRun = async (message: string) => {
			await ctx.runMutation(internal.studio.internal.setModelStudioStatus, {
				runId: args.runId,
				status: "failed",
				lastError: message,
			});
		};

		let submitted: Awaited<ReturnType<typeof submitVideoJob>>;
		try {
			submitted = await submitVideoJob(ctx, {
				request: adapted.request,
				target: { modelStudioRunId: args.runId },
				videoParams: parsedParams,
				videoPrompt: adapted.request.prompt,
				warnings: adapted.warnings,
			});
		} catch (error) {
			await failRun(
				error instanceof Error ? error.message : "Video generation failed.",
			);
			throw error;
		}
		return await settleSubmittedVideoJob(ctx, submitted);
	},
});

// ── Poll continuation + webhook (self-rescheduling until terminal) ──────

/**
 * Polling side of a video job. Re-arms a successor BEFORE doing any network
 * work so the chain survives a crash, timeout, or OOM. Without a webhook it
 * polls for one action budget and replaces the safety-net successor with an
 * immediate continuation; with a webhook it runs one status check per
 * scheduled run every VIDEO_WEBHOOK_FALLBACK_POLL_MS. Terminal transitions
 * cancel the pending successor atomically.
 */
export const continueVideoPoll = internalAction({
	args: {
		jobRecordId: v.id("openRouterVideoJobs"),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		const record = await loadVideoJob(ctx, args.jobRecordId);
		if (!record || TERMINAL_VIDEO_JOB_STATUSES.has(record.status)) {
			return null;
		}
		const webhook = Boolean(record.webhookSigningSecret);
		// Pre-arm a successor before doing any work so a crash / OOM / action
		// timeout never breaks the chain and leaves the run stuck.
		const armed: Id<"_scheduled_functions"> | null = await ctx.runMutation(
			internal.studio.internal.armNextVideoPoll,
			{
				jobRecordId: args.jobRecordId,
				delayMs: webhook
					? VIDEO_WEBHOOK_FALLBACK_POLL_MS
					: POLL_SAFETY_NET_DELAY_MS,
			},
		);
		if (!armed) {
			return null;
		}

		let outcome: "finished" | "pending" | "busy" | "retry";
		try {
			outcome = await pollVideoJob(
				ctx,
				args.jobRecordId,
				webhook
					? { budgetMs: 0, intervalMs: 0 }
					: { budgetMs: POLL_RETRY_EVENT_MS, intervalMs: VIDEO_POLLING_INTERVAL },
			);
		} catch (error) {
			const message =
				error instanceof Error ? error.message : "Video polling failed.";
			if (isPermanentVideoStatusError(error)) {
				await failVideoJob(ctx, {
					jobRecordId: args.jobRecordId,
					message,
				});
				return null;
			}
			await ctx.runMutation(internal.studio.internal.recordVideoPollError, {
				jobRecordId: args.jobRecordId,
				message,
				retryDelayMs: VIDEO_WEBHOOK_FALLBACK_POLL_MS,
				maxConsecutiveErrors: MAX_VIDEO_POLL_ERRORS,
				maxJobAgeMs: VIDEO_JOB_MAX_AGE_MS,
			});
			return null;
		}
		if (outcome === "finished" || outcome === "retry") {
			// Terminal transitions cancelled the pre-armed successor; finalize
			// retries already replaced it with a prompt retry poll.
			return null;
		}
		if (!webhook) {
			// Replace the 10.5-minute safety net with the actual next poll.
			await ctx.runMutation(internal.studio.internal.armNextVideoPoll, {
				jobRecordId: args.jobRecordId,
				delayMs: outcome === "busy" ? VIDEO_WEBHOOK_FALLBACK_POLL_MS : 0,
			});
		}
		return null;
	},
});

/**
 * Scheduled by the Gateway webhook receiver (convex/http.ts) after the
 * delivery's signature checks out. The payload only says the job reached a
 * terminal state, so this re-checks the status with the Gateway before
 * storing anything. Transient errors are left to the polling fallback.
 */
export const handleVideoJobWebhook = internalAction({
	args: {
		jobRecordId: v.id("openRouterVideoJobs"),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		try {
			await pollVideoJob(ctx, args.jobRecordId, {
				budgetMs: 0,
				intervalMs: 0,
			});
		} catch (error) {
			if (isPermanentVideoStatusError(error)) {
				await failVideoJob(ctx, {
					jobRecordId: args.jobRecordId,
					message:
						error instanceof Error ? error.message : "Video polling failed.",
				});
				return null;
			}
			console.warn(
				"Video webhook check failed; the polling fallback will retry.",
				error instanceof Error ? error.message : error,
			);
		}
		return null;
	},
});

/** Retry delays for backfilling billed video cost when the ledger lags completion. */
const VIDEO_COST_BACKFILL_DELAYS_MS = [15_000, 45_000, 120_000] as const;

/**
 * Fill in `galleryVideos.actualCostUsd` after completion when the Gateway
 * webhook arrived faster than the billing ledger indexed the generation.
 */
export const backfillVideoCost = internalAction({
	args: {
		videoId: v.id("galleryVideos"),
		generationId: v.string(),
		attempt: v.optional(v.number()),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		const cost = await fetchGatewayGenerationCostUsd(args.generationId, 1);
		if (cost !== undefined) {
			await ctx.runMutation(internal.studio.internal.setGalleryVideoActualCost, {
				videoId: args.videoId,
				actualCostUsd: cost,
			});
			return null;
		}
		const attempt = args.attempt ?? 1;
		const nextDelayMs = VIDEO_COST_BACKFILL_DELAYS_MS[attempt];
		if (nextDelayMs !== undefined) {
			await ctx.scheduler.runAfter(
				nextDelayMs,
				internal.studio.actions.backfillVideoCost,
				{
					videoId: args.videoId,
					generationId: args.generationId,
					attempt: attempt + 1,
				},
			);
		}
		return null;
	},
});

// ── Model studio titles ─────────────────────────────────────────────────

async function modelStudioTitleGeneration(
	ctx: ActionCtx,
	args: { runId: Id<"modelStudioRuns">; force?: boolean },
): Promise<string> {
	const run: Doc<"modelStudioRuns"> | null = await ctx.runQuery(
		internal.studio.queries.getModelStudioRunDoc,
		{ runId: args.runId },
	);
	if (!run) {
		throw new Error("Run not found.");
	}
	if (!args.force && run.title?.trim()) {
		return run.title;
	}

	const prompt = (run.prompt as string | undefined)?.trim();
	const modelId = run.selectedModelId;
	const modelLabel =
		modelId && isVideoModelId(modelId)
			? MODEL_CAPABILITY_PROFILES[modelId as VideoModelId].displayName
			: null;
	const fallback = modelLabel ?? "Model Run";

	const context = prompt ? `Video prompt: ${prompt.slice(0, 600)}` : "";
	if (!context.trim()) {
		return fallback;
	}

	try {
		const result = await generateText({
			model: gatewayLanguageModel(TITLE_MODEL_ID),
			reasoning: LLM_NO_REASONING_LEVEL,
			instructions:
				"You write short, clear titles for video-generation runs (under 60 characters). No quotes, emoji, hashtags, or trailing punctuation.",
			prompt: `Write a short title for this run.\n\n${context}`,
		});
		const title =
			result.text.replace(/^["'`\s]+|["'`\s]+$/g, "").trim().slice(0, 90) ||
			fallback;
		await ctx.runMutation(internal.studio.internal.setModelStudioTitle, {
			runId: args.runId,
			title,
		});
		return title;
	} catch {
		return fallback;
	}
}

export const generateModelStudioTitle = action({
	args: {
		runId: v.id("modelStudioRuns"),
		force: v.optional(v.boolean()),
	},
	returns: v.string(),
	handler: async (ctx, args): Promise<string> => {
		await requireAdmin(ctx);
		return await modelStudioTitleGeneration(ctx, args);
	},
});

export const generateModelStudioTitleScheduled = internalAction({
	args: {
		runId: v.id("modelStudioRuns"),
		force: v.optional(v.boolean()),
	},
	returns: v.string(),
	handler: async (ctx, args): Promise<string> => {
		return await modelStudioTitleGeneration(ctx, args);
	},
});

export const refreshModelCatalog = action({
	args: {},
	returns: v.any(),
	handler: async (ctx) => {
		await requireAdmin(ctx);
		// Public catalog (no auth): GET https://ai-gateway.vercel.sh/v1/models.
		const models = await fetchGatewayVideoModels();
		const byId = new Map(models.map((model) => [model.id, model]));
		const filtered: CachedVideoModelPricing[] = [];
		for (const modelId of VIDEO_MODEL_IDS) {
			// Mode-split models share one price; read the text-to-video entry.
			const route = resolveVideoRoute(modelId, {
				hasFirstFrame: false,
				hasReferences: false,
			});
			const pricing = byId.get(route.providerModelId)?.pricing;
			if (!pricing || typeof pricing !== "object") {
				continue;
			}
			filtered.push({
				id: modelId,
				gatewayModelId: route.providerModelId,
				mode: klingModeForModel(modelId),
				pricing: pricing as GatewayVideoPricing,
			});
		}

		const payload = JSON.stringify(filtered);
		const fetchedAt = Date.now();
		await ctx.runMutation(internal.studio.internal.setCatalogCache, {
			payload,
			fetchedAt,
		});

		return {
			fetchedAt,
			models: filtered,
			profiles: MODEL_CAPABILITY_PROFILES,
		};
	},
});

/** Shared title-generation logic used by both the public and internal actions. */
async function runTitleGeneration(
	ctx: ActionCtx,
	args: { runId: Id<"generationRuns">; force?: boolean },
): Promise<string> {
	const run: Doc<"generationRuns"> | null = await ctx.runQuery(
		internal.studio.queries.getRunDoc,
		{ runId: args.runId },
	);
	if (!run) {
		throw new Error("Run not found.");
	}
	// Only fill an empty title; never overwrite an existing one unless forced
	// (manual "regenerate title"). This keeps plan regeneration from churning titles.
	if (!args.force && run.title?.trim()) {
		return run.title;
	}

	const shloka = (run.shlokaText as string | undefined)?.trim();
	const fallback = "Shloka Run";

	const context = shloka ? `Shloka: ${shloka.slice(0, 600)}` : "";
	if (!context.trim()) {
		// Nothing to summarize yet — leave the title null (UI shows a neutral
		// fallback) so the real generation can happen once content exists.
		return fallback;
	}

	try {
		const result = await generateText({
			model: gatewayLanguageModel(TITLE_MODEL_ID),
			reasoning: LLM_NO_REASONING_LEVEL,
			instructions:
				"You write short, clear titles for video-generation runs (under 60 characters). No quotes, emoji, hashtags, or trailing punctuation.",
			prompt: `Write a short title for this run.\n\n${context}`,
		});
		const title =
			result.text.replace(/^["'`\s]+|["'`\s]+$/g, "").trim().slice(0, 90) ||
			fallback;
		await ctx.runMutation(internal.studio.internal.setRunTitle, {
			runId: args.runId,
			title,
		});
		return title;
	} catch {
		// Generation failed — leave the title null rather than dumping raw
		// content; the user can retry via "Regenerate title".
		return fallback;
	}
}

/** Public: called from the client ("Regenerate title" in the sidebar). */
export const generateRunTitle = action({
	args: {
		runId: v.id("generationRuns"),
		force: v.optional(v.boolean()),
	},
	returns: v.string(),
	handler: async (ctx, args): Promise<string> => {
		await requireAdmin(ctx);
		return await runTitleGeneration(ctx, args);
	},
});

/**
 * Internal: scheduled from mutations (run creation, draft updates, plan
 * commits). Scheduler-invoked functions carry no user auth, so this variant
 * skips requireAdmin — internal functions are only callable by other Convex
 * functions, which is safe.
 */
export const generateRunTitleScheduled = internalAction({
	args: {
		runId: v.id("generationRuns"),
		force: v.optional(v.boolean()),
	},
	returns: v.string(),
	handler: async (ctx, args): Promise<string> => {
		return await runTitleGeneration(ctx, args);
	},
});
