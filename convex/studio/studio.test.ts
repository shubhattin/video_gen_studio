import { convexTest } from "convex-test";
import { describe, expect, it, vi } from "vitest";
import { api, internal } from "../_generated/api";
import schema from "../schema";
import { modules } from "../test.setup";
import { defaultVideoParams, validateVideoParams } from "../lib/schemas";
import { DEFAULT_PLANNER_SYSTEM_PROMPT } from "../lib/plannerPrompt";
import { MAX_REVISIONS } from "../lib/revisions";
import { signGatewayWebhook } from "../lib/gatewayWebhook";

const generateTextMock = vi.hoisted(() => vi.fn());
vi.mock("ai", async (importOriginal) => ({
	...(await importOriginal<typeof import("ai")>()),
	generateText: generateTextMock,
}));
vi.mock("../lib/providers", () => ({
	gatewayLanguageModel: () => ({}),
	requireEnv: (_name: string, value: string | undefined) => value ?? "test-key",
	getGatewayProvider: () => {
		throw new Error("getGatewayProvider should not be called in unit tests");
	},
	getOpenRouterApiKey: () => "test-key",
	getOpenAIProvider: () => {
		throw new Error("getOpenAIProvider should not be called in unit tests");
	},
}));

const checkVideoJobMock = vi.hoisted(() => vi.fn());
const startVideoJobMock = vi.hoisted(() => vi.fn());
const downloadVideoOutputMock = vi.hoisted(() => vi.fn());
const fetchGenerationCostMock = vi.hoisted(() => vi.fn());
vi.mock("../lib/videoProviders", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../lib/videoProviders")>();
	return {
		...actual,
		checkVideoJob: checkVideoJobMock,
		downloadVideoOutput: (...args: unknown[]) =>
			downloadVideoOutputMock.getMockImplementation()
				? downloadVideoOutputMock(...args)
				: Promise.resolve({
						bytes:
							((args[0] as { bytes?: Uint8Array } | undefined)?.bytes) ??
							new Uint8Array([1, 2, 3]),
						mimeType: "video/mp4",
					}),
		fetchGatewayGenerationCostUsd: (...args: unknown[]) =>
			fetchGenerationCostMock.getMockImplementation()
				? fetchGenerationCostMock(...args)
				: Promise.resolve(0.1),
		fetchGatewayVideoModels: async () => [],
		startVideoJob: startVideoJobMock,
	};
});

vi.mock("../lib/r2", () => ({
	buildStudioObjectKey: ({
		kind,
		mimeType,
	}: {
		kind: string;
		mimeType: string;
	}) => {
		const ext = mimeType.includes("png")
			? "png"
			: mimeType.includes("jpeg")
				? "jpg"
				: "bin";
		return `studio/gallery/${kind}/test.${ext}`;
	},
	createPresignedPutUrl: async ({ objectKey }: { objectKey: string }) =>
		`https://r2.example/put/${objectKey}`,
	createPresignedGetUrl: async ({ objectKey }: { objectKey: string }) =>
		`https://r2.example/get/${objectKey}`,
	headObject: async () => ({
		contentType: "image/png",
		contentLength: 4,
		etag: '"abc"',
	}),
	putObjectBytes: async ({ objectKey }: { objectKey: string }) => objectKey,
	deleteObjects: async () => undefined,
	deleteObject: async () => undefined,
	getR2Client: () => {
		throw new Error("getR2Client should not be called in unit tests");
	},
	getR2ApiOrigin: () => "https://account.r2.cloudflarestorage.com",
}));

const ADMIN_IDENTITY = {
	subject: "admin-user",
	issuer: "https://auth.test",
	role: "admin",
} as const;

const MEMBER_IDENTITY = {
	subject: "member-user",
	issuer: "https://auth.test",
	role: "user",
} as const;

function adminConvex() {
	return convexTest(schema, modules).withIdentity(ADMIN_IDENTITY);
}

const SCENE = {
	sceneNumber: 1,
	intent: "Opening",
	subject: "Temple path",
	action: "Gentle drift",
	scene: "Twilight courtyard",
	style: "Warm marigold and sandalwood, soft gold light",
	camera: "Slow push-in",
	audio: "Quiet ambience",
};

const PLAN_BUDGET = {
	modelId: "bytedance/seedance-2.5",
	aspectRatio: "9:16",
	resolution: "720p",
	durationSeconds: 8,
	maxPromptChars: 4000,
};

/** commitPlanRevision args for a root turn (planId added per test). */
const ROOT_TURN = {
	userMessage: "## Shloka\n...",
	imagePrompt: "Portrait warm temple courtyard with soft diya glow",
	videoScenes: [SCENE],
	plannerModel: "openai/gpt-5.6-terra",
	plannerReasoning: "medium",
	lastModelParamsUsed: PLAN_BUDGET,
} as {
	userMessage: string;
	imagePrompt: string;
	videoScenes: (typeof SCENE)[];
	plannerModel: string;
	plannerReasoning: string;
	plannerSystemPrompt?: string;
	revisionPrompt?: string;
	lastModelParamsUsed: typeof PLAN_BUDGET;
};

async function createRunWithPlan() {
	const t = adminConvex();
	const { runId, planId } = await t.mutation(api.studio.mutations.createShlokaDraft, {
		shlokaText: "धर्मक्षेत्रे कुरुक्षेत्रे",
		customInstructions: "Twilight forest mood",
	});
	return { t, runId, planId };
}

describe("shloka runs and plans", () => {
	it("creates a run with a default Plan 1 draft", async () => {
		const t = adminConvex();
		const { runId, planId } = await t.mutation(api.studio.mutations.createShlokaDraft, {
			shlokaText: "Test shloka",
			customInstructions: "Warm mood",
		});

		const run = await t.query(api.studio.queries.getRun, { runId });
		expect(run?.status).toBe("draft");
		expect(run?.imageSize).toBe("1024x1536");
		expect(run?.activePlanId).toBe(planId);
		expect(run?.attachedImageIds).toEqual([]);
		expect(run?.images).toEqual([]);

		const plans = await t.query(api.studio.queries.listPlansForRun, { runId });
		expect(plans).toHaveLength(1);
		expect(plans[0]._id).toBe(planId);
		expect(plans[0].attemptNumber).toBe(1);
		expect(plans[0].status).toBe("draft");
		expect(plans[0].videoParams.modelId).toBe("alibaba/happywan");
		expect(plans[0].videoParams.aspectRatio).toBe("9:16");
		expect(plans[0].revisions).toEqual([]);
		expect(plans[0].activeRevision).toBeNull();
	});

	it("commits a root revision with the generation config snapshot", async () => {
		const { t, runId, planId } = await createRunWithPlan();

		await t.mutation(internal.studio.internal.commitPlanRevision, {
			...ROOT_TURN,
			planId,
		});

		const run = await t.query(api.studio.queries.getRun, { runId });
		expect(run?.status).toBe("plan_ready");
		expect(run?.activePlan?.activeRevision?.imagePrompt).toContain("Portrait");
		expect(
			run?.activePlan?.activeRevision?.lastModelParamsUsed.maxPromptChars,
		).toBe(4000);

		const plan = await t.query(api.studio.queries.getPlan, { runId, planId });
		expect(plan?.status).toBe("ready");
		expect(plan?.revisions).toHaveLength(1);
		expect(plan?.activeRevisionIndex).toBe(0);
		expect(plan?.activeRevision?.videoScenes).toHaveLength(1);
	});

	it("appends revisions from any base and regenerate wipes them", async () => {
		const { t, runId, planId } = await createRunWithPlan();
		const commit = (args: Partial<typeof ROOT_TURN> & { parentIndex?: number }) =>
			t.mutation(internal.studio.internal.commitPlanRevision, {
				...ROOT_TURN,
				...args,
				planId,
			});

		await commit({ plannerSystemPrompt: "conversation system prompt" });
		await commit({
			parentIndex: 0,
			revisionPrompt: "Make it dusk",
			imagePrompt: "A dusk temple courtyard with cooler blue light",
		});
		// Branch from the root again — appended as revision 3, not inserted.
		const branched = await commit({
			parentIndex: 0,
			revisionPrompt: "Add a river",
			imagePrompt: "A riverside temple courtyard at golden hour",
			plannerSystemPrompt: "ignored on revise",
		});
		expect(branched).toBe(2);

		let plan = await t.query(api.studio.queries.getPlan, { runId, planId });
		expect(plan?.revisions).toHaveLength(3);
		expect(plan?.activeRevisionIndex).toBe(2);
		expect(plan?.revisions[2].parentIndex).toBe(0);
		expect(plan?.revisions[2].revisionPrompt).toBe("Add a river");
		// The conversation keeps its original system prompt.
		expect(plan?.plannerSystemPrompt).toBe("conversation system prompt");

		await t.mutation(api.studio.mutations.selectPlanRevision, {
			runId,
			planId,
			revisionIndex: 1,
		});
		plan = await t.query(api.studio.queries.getPlan, { runId, planId });
		expect(plan?.activeRevision?.imagePrompt).toContain("dusk");

		await expect(
			t.mutation(api.studio.mutations.selectPlanRevision, {
				runId,
				planId,
				revisionIndex: 7,
			}),
		).rejects.toThrow("no longer exists");
		await expect(commit({ parentIndex: 9 })).rejects.toThrow("no longer exists");

		await commit({ plannerSystemPrompt: "fresh conversation" });
		plan = await t.query(api.studio.queries.getPlan, { runId, planId });
		expect(plan?.revisions).toHaveLength(1);
		expect(plan?.revisions[0].parentIndex).toBeUndefined();
		expect(plan?.plannerSystemPrompt).toBe("fresh conversation");
	});

	it("revises from the shown revision's conversation, including edits", async () => {
		const { t, runId, planId } = await createRunWithPlan();
		await t.mutation(api.studio.mutations.updateDraft, {
			runId,
			plannerPromptSelection: { kind: "default" },
		});
		await t.mutation(internal.studio.internal.commitPlanRevision, {
			...ROOT_TURN,
			planId,
			userMessage: "ROOT USER TURN",
			plannerSystemPrompt: "CONVERSATION SYSTEM PROMPT",
		});
		// A manual edit must be what the model sees as its previous answer.
		await t.mutation(api.studio.mutations.updatePlanContent, {
			runId,
			planId,
			revisionIndex: 0,
			imagePrompt: "Hand-edited image prompt with a moonlit river",
		});

		const revisedOutput = {
			kind: "single-clip",
			expectedIdealVideoDuration: null,
			imagePrompt: "Revised image prompt with a moonlit river at dusk",
			videoScenes: [{ ...SCENE, audio: null }],
			generalVideoInstructions: "No text overlays.",
		};
		generateTextMock.mockResolvedValue({ output: revisedOutput, warnings: [] });

		const revise = (baseRevisionIndex: number, prompt: string) =>
			t.action(api.studio.actions.revisePlan, {
				runId,
				planId,
				baseRevisionIndex,
				prompt,
			});
		await revise(0, "  Make it dusk  ");

		const call = generateTextMock.mock.calls[0]![0];
		expect(call.instructions).toContain("CONVERSATION SYSTEM PROMPT");
		expect(call.messages).toHaveLength(3);
		expect(call.messages[0]).toEqual({ role: "user", content: "ROOT USER TURN" });
		expect(call.messages[1].role).toBe("assistant");
		expect(JSON.parse(call.messages[1].content)).toMatchObject({
			kind: "single-clip",
			imagePrompt: "Hand-edited image prompt with a moonlit river",
		});
		expect(call.messages[2].role).toBe("user");
		expect(call.messages[2].content).toContain('"""\nMake it dusk\n"""');
		expect(call.messages[2].content).toContain("Target video length: 8 seconds");

		let plan = await t.query(api.studio.queries.getPlan, { runId, planId });
		expect(plan?.status).toBe("ready");
		expect(plan?.revisions).toHaveLength(2);
		expect(plan?.activeRevisionIndex).toBe(1);
		expect(plan?.revisions[1]).toMatchObject({
			parentIndex: 0,
			revisionPrompt: "Make it dusk",
			imagePrompt: revisedOutput.imagePrompt,
		});
		expect(plan?.revisions[1].userMessage).toBe(call.messages[2].content);

		// Branch: revising revision 1 carries its chain; revising 0 again does not.
		await revise(1, "Slower camera");
		expect(generateTextMock.mock.calls[1]![0].messages).toHaveLength(5);
		await revise(0, "Add a river");
		expect(generateTextMock.mock.calls[2]![0].messages).toHaveLength(3);
		plan = await t.query(api.studio.queries.getPlan, { runId, planId });
		expect(plan?.revisions.map((r: { parentIndex?: number }) => r.parentIndex)).toEqual(
			[undefined, 0, 1, 0],
		);

		await expect(revise(0, "   ")).rejects.toThrow("Describe what to change");
	});

	it("caps revisions per plan", async () => {
		const { t, planId } = await createRunWithPlan();
		await t.mutation(internal.studio.internal.commitPlanRevision, {
			...ROOT_TURN,
			planId,
		});
		for (let i = 1; i < MAX_REVISIONS; i++) {
			await t.mutation(internal.studio.internal.commitPlanRevision, {
				...ROOT_TURN,
				planId,
				parentIndex: i - 1,
			});
		}
		await expect(
			t.mutation(internal.studio.internal.commitPlanRevision, {
				...ROOT_TURN,
				planId,
				parentIndex: 0,
			}),
		).rejects.toThrow("revision limit");
	});

	it("creates additional plans that inherit config and become active", async () => {
		const { t, runId, planId } = await createRunWithPlan();

		await t.mutation(api.studio.mutations.updatePlanConfig, {
			runId,
			planId,
			videoParams: {
				modelId: "kwaivgi/kling-v3.0-pro",
				aspectRatio: "16:9",
				resolution: "720p",
				durationSeconds: 5,
			},
		});

		const secondPlanId = await t.mutation(api.studio.mutations.createPlan, {
			runId,
		});
		expect(secondPlanId).not.toBe(planId);

		const run = await t.query(api.studio.queries.getRun, { runId });
		expect(run?.activePlanId).toBe(secondPlanId);

		const plans = await t.query(api.studio.queries.listPlansForRun, { runId });
		expect(plans).toHaveLength(2);
		const second = plans.find(
			(plan: { _id: string }) => plan._id === secondPlanId,
		)!;
		expect(second.attemptNumber).toBe(2);
		// Inherits the active plan's tuned config.
		expect(second.videoParams.modelId).toBe("kwaivgi/kling-v3.0-pro");
		expect(second.status).toBe("draft");
	});

	it("rejects invalid plan configs", async () => {
		const { t, runId, planId } = await createRunWithPlan();
		await expect(
			t.mutation(api.studio.mutations.updatePlanConfig, {
				runId,
				planId,
				videoParams: {
					modelId: "not-a-model",
					aspectRatio: "9:16",
					resolution: "720p",
					durationSeconds: 8,
				},
			}),
		).rejects.toThrow();
	});

	it("edits generated plan content and requires a ready plan", async () => {
		const { t, runId, planId } = await createRunWithPlan();

		await expect(
			t.mutation(api.studio.mutations.updatePlanContent, {
				runId,
				planId,
				revisionIndex: 0,
				imagePrompt: "A warm illustrated temple courtyard at dawn",
			}),
		).rejects.toThrow("Generate the plan");

		await t.mutation(internal.studio.internal.commitPlanRevision, {
			...ROOT_TURN,
			planId,
			plannerSystemPrompt: DEFAULT_PLANNER_SYSTEM_PROMPT,
		});
		await t.mutation(internal.studio.internal.commitPlanRevision, {
			...ROOT_TURN,
			planId,
			parentIndex: 0,
		});

		// Edits land on the named revision only.
		await t.mutation(api.studio.mutations.updatePlanContent, {
			runId,
			planId,
			revisionIndex: 0,
			imagePrompt: "A dusk temple courtyard with cooler blue light",
			videoScenes: [{ ...SCENE, intent: "Dusk" }],
		});

		const plan = await t.query(api.studio.queries.getPlan, { runId, planId });
		expect(plan?.revisions[0].imagePrompt).toContain("dusk");
		expect(plan?.revisions[0].videoScenes[0]?.intent).toBe("Dusk");
		expect(plan?.revisions[1].imagePrompt).toContain("Portrait");

		await expect(
			t.mutation(api.studio.mutations.updatePlanContent, {
				runId,
				planId,
				revisionIndex: 0,
				imagePrompt: "short",
			}),
		).rejects.toThrow("at least 20 characters");
	});

	it("selects, renames, and deletes plans with active fallback", async () => {
		const { t, runId, planId } = await createRunWithPlan();
		const secondPlanId = await t.mutation(api.studio.mutations.createPlan, {
			runId,
		});

		await t.mutation(api.studio.mutations.renamePlan, {
			planId: secondPlanId,
			title: "Dawn cut",
		});
		let plans = await t.query(api.studio.queries.listPlansForRun, { runId });
		expect(
			plans.find((plan: { _id: string }) => plan._id === secondPlanId)!.title,
		).toBe("Dawn cut");

		// Switch back to Plan 1.
		await t.mutation(api.studio.mutations.selectPlan, { runId, planId });
		let run = await t.query(api.studio.queries.getRun, { runId });
		expect(run?.activePlanId).toBe(planId);

		// Deleting the active plan falls back to the latest remaining.
		await t.mutation(api.studio.mutations.deletePlan, { runId, planId });
		run = await t.query(api.studio.queries.getRun, { runId });
		expect(run?.activePlanId).toBe(secondPlanId);

		// Deleting the last remaining plan clears the active pointer.
		await t.mutation(api.studio.mutations.deletePlan, { runId, planId: secondPlanId });
		run = await t.query(api.studio.queries.getRun, { runId });
		expect(run?.activePlanId).toBeUndefined();

		plans = await t.query(api.studio.queries.listPlansForRun, { runId });
		expect(plans).toHaveLength(0);
	});

	it("updates run-level draft fields only", async () => {
		const { t, runId } = await createRunWithPlan();
		await t.mutation(api.studio.mutations.updateDraft, {
			runId,
			shlokaText: "Updated shloka",
			customInstructions: "Cooler tones",
			imageSize: "1024x1024",
		});
		const run = await t.query(api.studio.queries.getRun, { runId });
		expect(run?.shlokaText).toBe("Updated shloka");
		expect(run?.customInstructions).toBe("Cooler tones");
		expect(run?.imageSize).toBe("1024x1024");
		// Plan content lives on the plan row, not the run.
		const plans = await t.query(api.studio.queries.listPlansForRun, { runId });
		expect(plans[0]!.revisions).toEqual([]);
	});

	it("deletes a run and its plans", async () => {
		const { t, runId } = await createRunWithPlan();
		await t.mutation(api.studio.mutations.deleteRun, { runId });
		expect(await t.query(api.studio.queries.getRun, { runId })).toBeNull();
		const plans = await t.query(api.studio.queries.listPlansForRun, { runId });
		expect(plans).toHaveLength(0);
	});
});

describe("gallery references and guarded deletes", () => {
	it("lists runs that reference a gallery image", async () => {
		const { t, runId } = await createRunWithPlan();
		const imageId = await t.mutation(internal.studio.internal.insertGalleryImage, {
			runId,
			objectKey: "studio/gallery/images/ref.png",
			meta: { mimeType: "image/png", bytes: 4 },
			source: "generated",
		});
		const references = await t.query(
			api.studio.queries.listRunsReferencingImage,
			{ imageId },
		);
		expect(references).toHaveLength(1);
		expect(references[0].runId).toBe(runId);
		expect(references[0].kind).toBe("shloka");
	});

	it("keeps gallery media when a run is deleted or an image is removed", async () => {
		const { t, runId } = await createRunWithPlan();
		const objectKey = "studio/gallery/images/keep.png";
		const imageId = await t.mutation(internal.studio.internal.insertGalleryImage, {
			runId,
			objectKey,
			meta: { mimeType: "image/png", bytes: 4 },
			source: "uploaded",
		});

		await t.mutation(api.studio.mutations.removeReferenceImage, {
			runId,
			imageId,
		});
		const afterUnlink = await t.query(api.studio.queries.getRun, { runId });
		expect(afterUnlink?.images).toEqual([]);
		expect(
			await t.query(internal.studio.queries.objectKeyInGallery, { objectKey }),
		).toBe(true);

		await t.mutation(api.studio.mutations.attachGalleryImageToRun, {
			runId,
			imageId,
		});
		const reattached = await t.query(api.studio.queries.getRun, { runId });
		expect(reattached?.images).toHaveLength(1);

		await t.mutation(api.studio.mutations.deleteRun, { runId });
		expect(await t.query(api.studio.queries.getRun, { runId })).toBeNull();
		expect(
			await t.query(internal.studio.queries.objectKeyInGallery, { objectKey }),
		).toBe(true);
	});

	it("refuses to delete a video connected to a plan or model-studio run", async () => {
		const { t, runId, planId } = await createRunWithPlan();
		const videoId = await t.mutation(internal.studio.internal.insertGalleryVideo, {
			runId,
			video: {
				objectKey: "studio/gallery/videos/connected.mp4",
				meta: { mimeType: "video/mp4" },
				openRouterJobId: "or-connected",
				videoParams: defaultVideoParams("bytedance/seedance-2.5"),
				createdAt: Date.now(),
			},
		});
		await t.mutation(internal.studio.internal.appendPlanVideoOutput, {
			planId,
			videoId,
		});

		const connection = await t.query(
			api.studio.queries.getGalleryVideoRunConnection,
			{ videoId },
		);
		expect(connection?.runId).toBe(runId);
		expect(connection?.kind).toBe("shloka");

		await expect(
			t.mutation(api.studio.mutations.deleteGalleryVideo, { videoId }),
		).rejects.toThrow(/still connected to a run/);

		expect(
			await t.query(internal.studio.queries.objectKeyInGallery, {
				objectKey: "studio/gallery/videos/connected.mp4",
			}),
		).toBe(true);
	});

	it("deletes an abandoned video after confirmation", async () => {
		const t = adminConvex();
		const videoId = await t.mutation(internal.studio.internal.insertGalleryVideo, {
			video: {
				objectKey: "studio/gallery/videos/orphan.mp4",
				meta: { mimeType: "video/mp4" },
				openRouterJobId: "or-orphan",
				videoParams: defaultVideoParams("bytedance/seedance-2.5"),
				createdAt: Date.now(),
			},
		});

		const connection = await t.query(
			api.studio.queries.getGalleryVideoRunConnection,
			{ videoId },
		);
		expect(connection).toBeNull();

		await t.mutation(api.studio.mutations.deleteGalleryVideo, { videoId });
		expect(
			await t.query(internal.studio.queries.objectKeyInGallery, {
				objectKey: "studio/gallery/videos/orphan.mp4",
			}),
		).toBe(false);
	});
});

describe("model studio runs", () => {
	it("creates a direct run and appends video outputs", async () => {
		const t = adminConvex();
		const runId = await t.mutation(api.studio.mutations.createModelStudioDraft, {
			modelId: "google/veo-3.1-lite",
			prompt: "Temple courtyard at dusk",
		});

		let run = await t.query(api.studio.queries.getModelStudioRun, { runId });
		expect(run?.prompt).toBe("Temple courtyard at dusk");
		expect(run?.selectedModelId).toBe("google/veo-3.1-lite");
		expect(run?.status).toBe("draft");
		expect(run?.videos).toEqual([]);

		const videoId = await t.mutation(internal.studio.internal.insertGalleryVideo, {
			modelStudioRunId: runId,
			video: {
				objectKey: "studio/gallery/videos/model.mp4",
				meta: { mimeType: "video/mp4" },
				openRouterJobId: "or-model",
				videoParams: defaultVideoParams("google/veo-3.1-lite"),
				createdAt: Date.now(),
			},
		});
		await t.mutation(internal.studio.internal.appendModelStudioVideoOutput, {
			runId,
			videoId,
		});

		run = await t.query(api.studio.queries.getModelStudioRun, { runId });
		expect(run?.videos).toHaveLength(1);
		expect(run?.status).toBe("completed");

		const connection = await t.query(
			api.studio.queries.getGalleryVideoRunConnection,
			{ videoId },
		);
		expect(connection?.kind).toBe("model-studio");
		expect(connection?.runId).toBe(runId);
	});

	it("updates draft fields and rejects edits while generating", async () => {
		const t = adminConvex();
		const runId = await t.mutation(api.studio.mutations.createModelStudioDraft, {
			modelId: "bytedance/seedance-2.5",
		});
		await t.mutation(api.studio.mutations.updateModelStudioDraft, {
			runId,
			prompt: "A drifting boat on a lotus lake",
			selectedModelId: "bytedance/seedance-2.5",
		});
		const run = await t.query(api.studio.queries.getModelStudioRun, { runId });
		expect(run?.prompt).toBe("A drifting boat on a lotus lake");

		await t.run(async (ctx) => {
			await ctx.db.patch(runId, { status: "generating" });
		});
		await expect(
			t.mutation(api.studio.mutations.updateModelStudioDraft, {
				runId,
				prompt: "Changed while busy",
			}),
		).rejects.toThrow("busy");
	});

	it("deletes a model-studio run", async () => {
		const t = adminConvex();
		const runId = await t.mutation(api.studio.mutations.createModelStudioDraft, {
			modelId: "bytedance/seedance-2.5",
		});
		await t.mutation(api.studio.mutations.deleteModelStudioRun, { runId });
		expect(await t.query(api.studio.queries.getModelStudioRun, { runId })).toBeNull();
	});
});

describe("system prompt templates", () => {
	it("creates, lists, updates, and deletes templates", async () => {
		const t = adminConvex();
		const id = await t.mutation(api.studio.mutations.createSystemPromptTemplate, {
			title: "Concise devotional",
			kind: "video",
		});

		let list = await t.query(api.studio.queries.listSystemPromptTemplates, {});
		expect(list).toHaveLength(1);
		expect(list[0]._id).toBe(id);
		expect(list[0].title).toBe("Concise devotional");
		expect(list[0].content).toBe("");

		await t.mutation(api.studio.mutations.updateSystemPromptTemplate, {
			templateId: id,
			title: "Concise",
			content: "You are a concise creative director.",
		});

		list = await t.query(api.studio.queries.listSystemPromptTemplates, {});
		expect(list[0].title).toBe("Concise");
		expect(list[0].content).toBe("You are a concise creative director.");

		const single = await t.query(api.studio.queries.getSystemPromptTemplate, {
			templateId: id,
		});
		expect(single?.title).toBe("Concise");

		await t.mutation(api.studio.mutations.deleteSystemPromptTemplate, {
			templateId: id,
		});
		list = await t.query(api.studio.queries.listSystemPromptTemplates, {});
		expect(list).toHaveLength(0);
		expect(
			await t.query(api.studio.queries.getSystemPromptTemplate, { templateId: id }),
		).toBeNull();
	});

	it("requires a non-empty title and trims it", async () => {
		const t = adminConvex();
		await expect(
			t.mutation(api.studio.mutations.createSystemPromptTemplate, { title: "   ", kind: "video" }),
		).rejects.toThrow("Title is required.");
		const id = await t.mutation(api.studio.mutations.createSystemPromptTemplate, {
			title: "  Padded title  ",
			kind: "video",
		});
		const list = await t.query(api.studio.queries.listSystemPromptTemplates, {});
		expect(list[0].title).toBe("Padded title");
	});

	it("blocks planning without a selected system prompt", async () => {
		const t = adminConvex();
		const { runId, planId } = await t.mutation(api.studio.mutations.createShlokaDraft, {
			shlokaText: "No selection yet",
		});
		await expect(
			t.action(api.studio.actions.planShlokaRun, { runId, planId }),
		).rejects.toThrow("Select a system prompt template before planning.");
	});

	it("resolves default and template selections to prompt content", async () => {
		const t = adminConvex();
		const resolvedDefault = await t.query(
			internal.studio.queries.resolvePlannerPromptSelectionForRun,
			{ selection: { kind: "default" } },
		);
		expect(resolvedDefault.source).toBe("default");
		expect(resolvedDefault.content).toBe(DEFAULT_PLANNER_SYSTEM_PROMPT);

		const id = await t.mutation(api.studio.mutations.createSystemPromptTemplate, {
			title: "Custom",
			kind: "video",
		});
		await t.mutation(api.studio.mutations.updateSystemPromptTemplate, {
			templateId: id,
			content: "Custom planner instructions.",
		});

		const resolvedTemplate = await t.query(
			internal.studio.queries.resolvePlannerPromptSelectionForRun,
			{ selection: { kind: "template", templateId: id } },
		);
		expect(resolvedTemplate.source).toBe("template");
		expect(resolvedTemplate.content).toBe("Custom planner instructions.");
		expect(resolvedTemplate.templateId).toBe(id);
	});

	it("throws when a selected template was deleted", async () => {
		const t = adminConvex();
		const id = await t.mutation(api.studio.mutations.createSystemPromptTemplate, {
			title: "Temporary",
			kind: "video",
		});
		await t.mutation(api.studio.mutations.deleteSystemPromptTemplate, {
			templateId: id,
		});
		await expect(
			t.query(internal.studio.queries.resolvePlannerPromptSelectionForRun, {
				selection: { kind: "template", templateId: id },
			}),
		).rejects.toThrow("no longer exists");
	});

	it("persists planner prompt selection on runs and clears it with null", async () => {
		const t = adminConvex();
		const id = await t.mutation(api.studio.mutations.createSystemPromptTemplate, {
			title: "Draft selection",
			kind: "video",
		});

		const { runId } = await t.mutation(api.studio.mutations.createShlokaDraft, {
			shlokaText: "Selection run",
			plannerPromptSelection: { kind: "default" },
		});
		let run = await t.query(api.studio.queries.getRun, { runId });
		expect(run?.plannerPromptSelection).toEqual({ kind: "default" });

		await t.mutation(api.studio.mutations.updateDraft, {
			runId,
			plannerPromptSelection: { kind: "template", templateId: id },
		});
		run = await t.query(api.studio.queries.getRun, { runId });
		expect(run?.plannerPromptSelection).toEqual({
			kind: "template",
			templateId: id,
		});

		await t.mutation(api.studio.mutations.updateDraft, {
			runId,
			plannerPromptSelection: null,
		});
		run = await t.query(api.studio.queries.getRun, { runId });
		expect(run?.plannerPromptSelection).toBeUndefined();
	});

	it("clears run selections when a template is deleted", async () => {
		const t = adminConvex();
		const id = await t.mutation(api.studio.mutations.createSystemPromptTemplate, {
			title: "To delete",
			kind: "video",
		});
		const { runId } = await t.mutation(api.studio.mutations.createShlokaDraft, {
			shlokaText: "Deletion run",
			plannerPromptSelection: { kind: "template", templateId: id },
		});
		await t.mutation(api.studio.mutations.deleteSystemPromptTemplate, {
			templateId: id,
		});
		const run = await t.query(api.studio.queries.getRun, { runId });
		expect(run?.plannerPromptSelection).toBeUndefined();
	});
});

describe("video param validation", () => {
	it("rejects unsupported Veo duration", () => {
		expect(() =>
			validateVideoParams({
				modelId: "google/veo-3.1-lite",
				aspectRatio: "9:16",
				resolution: "720p",
				durationSeconds: 10,
			}),
		).toThrow();
	});

	it("accepts valid Kling configuration", () => {
		const params = validateVideoParams({
			modelId: "kwaivgi/kling-v3.0-std",
			aspectRatio: "9:16",
			resolution: "720p",
			durationSeconds: 5,
			generateAudio: true,
		});
		expect(params.durationSeconds).toBe(5);
	});

	it("rejects audio on Hailuo 3 Max (video-only model)", () => {
		expect(() =>
			validateVideoParams({
				modelId: "minimax/hailuo-3-max",
				aspectRatio: "9:16",
				resolution: "720p",
				durationSeconds: 5,
				generateAudio: true,
			}),
		).toThrow();
	});

	it("accepts Wan 2.7 and Seedance 2.5 configs", () => {
		expect(
			validateVideoParams({
				modelId: "alibaba/wan-2.7",
				aspectRatio: "9:16",
				resolution: "1080p",
				durationSeconds: 5,
				generateAudio: true,
			}).modelId,
		).toBe("alibaba/wan-2.7");

		expect(
			validateVideoParams({
				modelId: "bytedance/seedance-2.5",
				aspectRatio: "16:9",
				resolution: "720p",
				durationSeconds: 8,
				generateAudio: true,
			}).durationSeconds,
		).toBe(8);
	});
});

describe("prompt limits", () => {
	it("truncates Kling prompts over 2500 chars", async () => {
		const { fitPromptToLimit } = await import("../lib/videoAdapters");
		const long = "a".repeat(3000);
		const fitted = fitPromptToLimit(long, 2500);
		expect(fitted.truncated).toBe(true);
		expect(fitted.prompt.length).toBeLessThanOrEqual(2500);
	});
});

describe("studio authorization", () => {
	it("rejects missing and non-admin identities on public queries and mutations", async () => {
		const backend = convexTest(schema, modules);
		const admin = backend.withIdentity(ADMIN_IDENTITY);
		const member = backend.withIdentity(MEMBER_IDENTITY);
		const { runId } = await admin.mutation(api.studio.mutations.createShlokaDraft, {
			shlokaText: "Auth gate shloka",
		});

		await expect(backend.query(api.studio.queries.getRun, { runId })).rejects.toThrow(
			"Not authenticated.",
		);
		await expect(member.query(api.studio.queries.getRun, { runId })).rejects.toThrow(
			"Admin access required.",
		);
		const run = await admin.query(api.studio.queries.getRun, { runId });
		expect(run?._id).toBe(runId);

		await expect(
			backend.mutation(api.studio.mutations.wipeAllStudioData, {}),
		).rejects.toThrow("Not authenticated.");
		await expect(
			member.mutation(api.studio.mutations.wipeAllStudioData, {}),
		).rejects.toThrow("Admin access required.");
		const wiped = await admin.mutation(api.studio.mutations.wipeAllStudioData, {});
		expect(wiped.runsDeleted).toBeGreaterThan(0);
	});

	it("rejects missing and non-admin identities on cost-bearing and R2 actions", async () => {
		const backend = convexTest(schema, modules);
		const admin = backend.withIdentity(ADMIN_IDENTITY);
		const member = backend.withIdentity(MEMBER_IDENTITY);
		const { runId, planId } = await admin.mutation(
			api.studio.mutations.createShlokaDraft,
			{ shlokaText: "Action auth shloka" },
		);
		const objectKey = "studio/gallery/images/auth.png";
		await admin.mutation(internal.studio.internal.insertGalleryImage, {
			runId,
			objectKey,
			meta: {
				mimeType: "image/png",
				width: 1024,
				height: 1536,
				bytes: 4,
			},
			source: "uploaded",
		});

		await expect(
			backend.action(api.studio.actions.planShlokaRun, { runId, planId }),
		).rejects.toThrow("Not authenticated.");
		await expect(
			member.action(api.studio.actions.planShlokaRun, { runId, planId }),
		).rejects.toThrow("Admin access required.");

		await expect(
			backend.action(api.studio.r2.getReadUrls, {
				objectKeys: [objectKey],
			}),
		).rejects.toThrow("Not authenticated.");
		await expect(
			member.action(api.studio.r2.getReadUrls, {
				objectKeys: [objectKey],
			}),
		).rejects.toThrow("Admin access required.");

		const urls = await admin.action(api.studio.r2.getReadUrls, {
			objectKeys: [objectKey],
		});
		expect(urls[objectKey]).toBe(`https://r2.example/get/${objectKey}`);
	});

	it("requires an admin bearer for the media HTTP fallback", async () => {
		const backend = convexTest(schema, modules);
		const admin = backend.withIdentity(ADMIN_IDENTITY);
		const member = backend.withIdentity(MEMBER_IDENTITY);
		const { runId } = await admin.mutation(api.studio.mutations.createShlokaDraft, {
			shlokaText: "Media proxy auth",
		});
		const objectKey = "studio/gallery/images/media.png";
		await admin.mutation(internal.studio.internal.insertGalleryImage, {
			runId,
			objectKey,
			meta: {
				mimeType: "image/png",
				width: 64,
				height: 64,
				bytes: 4,
			},
			source: "uploaded",
		});

		const mediaPath = `/studio/media?objectKey=${encodeURIComponent(objectKey)}`;
		const missing = await backend.fetch(mediaPath);
		expect(missing.status).toBe(401);
		expect(await missing.text()).toBe("Not authenticated.");

		const forbidden = await member.fetch(mediaPath);
		expect(forbidden.status).toBe(403);
		expect(await forbidden.text()).toBe("Admin access required.");

		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.startsWith("https://r2.example/")) {
				return new Response("fake-bytes", {
					status: 200,
					headers: {
						"Content-Type": "image/png",
						"Content-Length": "10",
					},
				});
			}
			return originalFetch(input, init);
		}) as typeof fetch;
		try {
			const allowed = await admin.fetch(mediaPath);
			expect(allowed.status).toBe(200);
			expect(await allowed.text()).toBe("fake-bytes");
			expect(allowed.headers.get("Content-Type")).toBe("image/png");
		} finally {
			globalThis.fetch = originalFetch;
		}
	});
});

describe("async video jobs (webhook + polling fallback)", () => {
	const SECRET = "job-signing-secret";

	async function setupJob(overrides: { jobId?: string; secret?: string } = {}) {
		const t = adminConvex();
		const runId = await t.mutation(api.studio.mutations.createModelStudioDraft, {
			modelId: "alibaba/happywan",
			prompt: "A lamp flickering",
		});
		const jobId = overrides.jobId ?? "job_test";
		const jobRecordId = await t.mutation(
			internal.studio.internal.createVideoJobRecord,
			{
				jobId,
				status: "pending",
				provider: "vercel-ai-gateway",
				providerModelId: "alibaba/happywan",
				operationJson: JSON.stringify({ gatewayJobId: jobId }),
				webhookSigningSecret: overrides.secret ?? SECRET,
				modelStudioRunId: runId,
				videoParams: defaultVideoParams("alibaba/happywan"),
				videoPrompt: "A lamp flickering",
			},
		);
		return { t, runId, jobId, jobRecordId };
	}

	async function deliver(
		t: ReturnType<typeof adminConvex>,
		jobId: string,
		secret = SECRET,
	) {
		const body = JSON.stringify({
			type: "video.generation.completed",
			data: { jobId, modelId: "alibaba/happywan", status: "completed" },
		});
		const signature = await signGatewayWebhook({
			rawBody: new TextEncoder().encode(body),
			secret,
			timestampSeconds: Date.now() / 1000,
		});
		return await t.fetch("/webhooks/video", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-ai-gateway-signature": signature,
			},
			body,
		});
	}

	const galleryVideos = (t: ReturnType<typeof adminConvex>) =>
		t.run(async (ctx) => await ctx.db.query("galleryVideos").collect());

	it("rejects unknown jobs, unsigned and mis-signed deliveries", async () => {
		const { t, jobId } = await setupJob();
		expect((await deliver(t, "job_unknown")).status).toBe(404);
		expect((await deliver(t, jobId, "wrong-secret")).status).toBe(401);
		const unsigned = await t.fetch("/webhooks/video", {
			method: "POST",
			body: JSON.stringify({ data: { jobId } }),
		});
		expect(unsigned.status).toBe(401);
		expect(
			(await t.fetch("/webhooks/video", { method: "POST", body: "{}" })).status,
		).toBe(400);
		expect(checkVideoJobMock).not.toHaveBeenCalled();
	});

	it("stores a webhook-completed video exactly once and clears signing secret + fallback poll", async () => {
		vi.useFakeTimers();
		try {
			checkVideoJobMock.mockReset();
			downloadVideoOutputMock.mockReset();
			checkVideoJobMock.mockResolvedValue({
				status: "completed",
				output: { kind: "bytes", bytes: new Uint8Array([9, 9]), mediaType: "video/mp4" },
				generationId: "gen_1",
				warnings: [],
			});
			const { t, runId, jobId, jobRecordId } = await setupJob();
			// Arm a pending fallback poll just like submitVideoJob does.
			const pollId = await t.mutation(internal.studio.internal.armNextVideoPoll, {
				jobRecordId,
				delayMs: 60_000,
			});
			expect(pollId).toBeTruthy();

			expect((await deliver(t, jobId)).status).toBe(204);
			// Advance only past the immediate webhook handler (not the +60s fallback
			// poll) so we verify completion cancels the pending fallback poll.
			vi.advanceTimersByTime(1000);
			await t.finishInProgressScheduledFunctions();

			const videos = await galleryVideos(t);
			expect(videos).toHaveLength(1);
			expect(videos[0]).toMatchObject({
				openRouterJobId: jobId,
				openRouterGenerationId: "gen_1",
				provider: "vercel-ai-gateway",
				providerModelId: "alibaba/happywan",
				actualCostUsd: 0.1,
				meta: { mimeType: "video/mp4", bytes: 2 },
			});
			const job = await t.query(internal.studio.queries.getVideoJobDoc, {
				jobRecordId,
			});
			expect(job?.status).toBe("completed");
			expect(job?.finalizingAt).toBeUndefined();
			expect(job?.finalizeToken).toBeUndefined();
			expect(job?.webhookSigningSecret).toBeUndefined();
			expect(job?.nextPollId).toBeUndefined();
			const scheduled = await t.run((ctx) =>
				ctx.db.system.get("_scheduled_functions", pollId!),
			);
			expect(scheduled?.state.kind).toBe("canceled");
			const run = await t.query(api.studio.queries.getModelStudioRun, { runId });
			expect(run?.status).toBe("completed");
			expect(run?.videos).toHaveLength(1);

			// A retried delivery (even after secret removal) and the fallback poller are both no-ops now.
			expect((await deliver(t, jobId)).status).toBe(204);
			// Advance only past the immediate webhook handler (not the +60s fallback
			// poll) so we verify completion cancels the pending fallback poll.
			vi.advanceTimersByTime(1000);
			await t.finishInProgressScheduledFunctions();
			await t.action(internal.studio.actions.continueVideoPoll, { jobRecordId });
			expect(await galleryVideos(t)).toHaveLength(1);
			expect(checkVideoJobMock).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("lets the polling fallback finish a job whose webhook never arrived", async () => {
		vi.useFakeTimers();
		try {
			checkVideoJobMock.mockReset();
			downloadVideoOutputMock.mockReset();
			checkVideoJobMock.mockResolvedValueOnce({ status: "pending" });
			checkVideoJobMock.mockResolvedValueOnce({
				status: "completed",
				output: { kind: "bytes", bytes: new Uint8Array([1]), mediaType: "video/mp4" },
				warnings: [],
			});
			const { t, jobRecordId } = await setupJob({ jobId: "job_poll" });
			// Webhook jobs: one status check per scheduled run, pre-arming the next poll.
			await t.action(internal.studio.actions.continueVideoPoll, { jobRecordId });
			expect(await galleryVideos(t)).toHaveLength(0);
			const afterPending = await t.query(internal.studio.queries.getVideoJobDoc, {
				jobRecordId,
			});
			expect(afterPending?.nextPollId).toBeTruthy();

			await t.action(internal.studio.actions.continueVideoPoll, { jobRecordId });
			expect(await galleryVideos(t)).toHaveLength(1);
			const afterComplete = await t.query(internal.studio.queries.getVideoJobDoc, {
				jobRecordId,
			});
			expect(afterComplete?.status).toBe("completed");
			expect(afterComplete?.nextPollId).toBeUndefined();
		} finally {
			vi.useRealTimers();
		}
	});

	it("records provider failures on the job and the run and clears signing secret", async () => {
		checkVideoJobMock.mockReset();
		downloadVideoOutputMock.mockReset();
		checkVideoJobMock.mockResolvedValue({ status: "failed", error: "Content blocked" });
		const { t, runId, jobRecordId } = await setupJob({ jobId: "job_fail" });
		await t.action(internal.studio.actions.handleVideoJobWebhook, { jobRecordId });
		const job = await t.query(internal.studio.queries.getVideoJobDoc, { jobRecordId });
		expect(job).toMatchObject({ status: "failed", errorMessage: "Content blocked" });
		expect(job?.webhookSigningSecret).toBeUndefined();
		const run = await t.query(api.studio.queries.getModelStudioRun, { runId });
		expect(run?.status).toBe("failed");
		expect(run?.lastError).toBe("Content blocked");
	});

	it("leases finalization with an owner token and never downgrades a finished job", async () => {
		const { t, jobRecordId } = await setupJob({ jobId: "job_lease" });
		const claim = (token: string) =>
			t.mutation(internal.studio.internal.claimVideoJobCompletion, {
				jobRecordId,
				token,
			});
		expect(await claim("worker-a")).toBe("claimed");
		expect(await claim("worker-b")).toBe("busy");

		// A stale/wrong token cannot release or fail the active lease owner.
		expect(
			await t.mutation(internal.studio.internal.releaseVideoJobFinalizing, {
				jobRecordId,
				token: "worker-stale",
				errorMessage: "late timeout",
				maxAttempts: 1,
				retryDelayMs: 15_000,
			}),
		).toBe("ignored");
		let job = await t.query(internal.studio.queries.getVideoJobDoc, { jobRecordId });
		expect(job?.status).toBe("pending");
		expect(job?.finalizeToken).toBe("worker-a");

		expect(
			await t.mutation(internal.studio.internal.setVideoJobStatus, {
				jobRecordId,
				status: "completed",
			}),
		).toBe(true);
		expect(await claim("worker-c")).toBe("done");
		expect(
			await t.mutation(internal.studio.internal.setVideoJobStatus, {
				jobRecordId,
				status: "failed",
				errorMessage: "late failure",
			}),
		).toBe(false);
		job = await t.query(internal.studio.queries.getVideoJobDoc, { jobRecordId });
		expect(job?.status).toBe("completed");
		expect(job?.webhookSigningSecret).toBeUndefined();
	});

	it("retries transient download errors instead of losing a paid clip, then fails after max attempts", async () => {
		vi.useFakeTimers();
		try {
			checkVideoJobMock.mockReset();
			downloadVideoOutputMock.mockReset();
			checkVideoJobMock.mockResolvedValue({
				status: "completed",
				output: { kind: "url", url: "https://cdn.example/clip.mp4", mediaType: "video/mp4" },
				generationId: "gen_retry",
				warnings: [],
			});
			downloadVideoOutputMock
				.mockRejectedValueOnce(new Error("Video download failed (HTTP 503)."))
				.mockResolvedValueOnce({
					bytes: new Uint8Array([7, 7, 7]),
					mimeType: "video/mp4",
				});

			const { t, runId, jobRecordId } = await setupJob({ jobId: "job_dl_retry" });
			await t.action(internal.studio.actions.handleVideoJobWebhook, { jobRecordId });

			let job = await t.query(internal.studio.queries.getVideoJobDoc, { jobRecordId });
			expect(job?.status).toBe("pending");
			expect(job?.finalizingAt).toBeUndefined();
			expect(job?.finalizeAttempts).toBe(1);
			expect(job?.nextPollId).toBeTruthy();
			expect(await galleryVideos(t)).toHaveLength(0);

			// Scheduled retry picks it up and stores the video.
			await t.finishAllScheduledFunctions(vi.runAllTimers);
			expect(await galleryVideos(t)).toHaveLength(1);
			job = await t.query(internal.studio.queries.getVideoJobDoc, { jobRecordId });
			expect(job?.status).toBe("completed");
			const run = await t.query(api.studio.queries.getModelStudioRun, { runId });
			expect(run?.status).toBe("completed");

			// Exhausting all 3 attempts marks the job and run failed.
			downloadVideoOutputMock.mockReset();
			downloadVideoOutputMock.mockRejectedValue(
				new Error("Video download failed (HTTP 503)."),
			);
			const second = await setupJob({ jobId: "job_dl_exhaust" });
			await second.t.action(internal.studio.actions.handleVideoJobWebhook, {
				jobRecordId: second.jobRecordId,
			});
			await second.t.finishAllScheduledFunctions(vi.runAllTimers);
			const failedJob = await second.t.query(
				internal.studio.queries.getVideoJobDoc,
				{ jobRecordId: second.jobRecordId },
			);
			expect(failedJob?.status).toBe("failed");
			expect(failedJob?.errorMessage).toContain("HTTP 503");
			const failedRun = await second.t.query(
				api.studio.queries.getModelStudioRun,
				{ runId: second.runId },
			);
			expect(failedRun?.status).toBe("failed");
		} finally {
			vi.useRealTimers();
		}
	});

	it("fails immediately on permanent status errors and bounds transient retries / pending age", async () => {
		vi.useFakeTimers();
		try {
			// Permanent 404 fails on the first check without rescheduling.
			checkVideoJobMock.mockReset();
			checkVideoJobMock.mockRejectedValueOnce(
				Object.assign(new Error("Job not found"), { statusCode: 404 }),
			);
			const perm = await setupJob({ jobId: "job_perm_404" });
			await perm.t.action(internal.studio.actions.continueVideoPoll, {
				jobRecordId: perm.jobRecordId,
			});
			const permJob = await perm.t.query(internal.studio.queries.getVideoJobDoc, {
				jobRecordId: perm.jobRecordId,
			});
			expect(permJob?.status).toBe("failed");
			expect(permJob?.nextPollId).toBeUndefined();
			expect(checkVideoJobMock).toHaveBeenCalledTimes(1);

			// Transient 503 retries up to MAX_VIDEO_POLL_ERRORS (10) and then fails.
			checkVideoJobMock.mockReset();
			checkVideoJobMock.mockRejectedValue(
				Object.assign(new Error("Gateway unavailable"), { statusCode: 503 }),
			);
			const trans = await setupJob({ jobId: "job_trans_503" });
			await trans.t.action(internal.studio.actions.continueVideoPoll, {
				jobRecordId: trans.jobRecordId,
			});
			await trans.t.finishAllScheduledFunctions(vi.runAllTimers);
			const transJob = await trans.t.query(internal.studio.queries.getVideoJobDoc, {
				jobRecordId: trans.jobRecordId,
			});
			expect(transJob?.status).toBe("failed");
			expect(checkVideoJobMock).toHaveBeenCalledTimes(10);

			// A job that stays pending past 1 hour times out cleanly.
			checkVideoJobMock.mockReset();
			checkVideoJobMock.mockResolvedValue({ status: "pending" });
			const aged = await setupJob({ jobId: "job_aged" });
			await aged.t.run(async (ctx) => {
				await ctx.db.patch(aged.jobRecordId, {
					createdAt: Date.now() - 61 * 60 * 1000,
				});
			});
			await aged.t.action(internal.studio.actions.continueVideoPoll, {
				jobRecordId: aged.jobRecordId,
			});
			const agedJob = await aged.t.query(internal.studio.queries.getVideoJobDoc, {
				jobRecordId: aged.jobRecordId,
			});
			expect(agedJob?.status).toBe("failed");
			expect(agedJob?.errorMessage).toMatch(/timed out/i);
		} finally {
			vi.useRealTimers();
		}
	});

	it("drives generateVideoForRun in webhook mode and restores image_ready on failure", async () => {
		vi.useFakeTimers();
		const previousSiteUrl = process.env.CONVEX_SITE_URL;
		process.env.CONVEX_SITE_URL = "https://studio.convex.site";
		try {
			startVideoJobMock.mockReset();
			checkVideoJobMock.mockReset();
			downloadVideoOutputMock.mockReset();
			startVideoJobMock.mockResolvedValue({
				provider: "vercel-ai-gateway",
				providerModelId: "bytedance/seedance-2.5",
				jobId: "job_shloka_wh",
				operationJson: JSON.stringify({ gatewayJobId: "job_shloka_wh" }),
				providerStatus: "queued",
				webhookSigningSecret: SECRET,
				warnings: [],
			});
			checkVideoJobMock.mockResolvedValue({
				status: "failed",
				error: "Safety filter triggered",
			});

			const { t, runId, planId } = await createRunWithPlan();
			await t.mutation(internal.studio.internal.commitPlanRevision, {
				...ROOT_TURN,
				planId,
			});
			// Attach a generated image so the run is in `image_ready` before generating.
			await t.mutation(internal.studio.internal.insertGalleryImage, {
				runId,
				objectKey: "studio/gallery/images/frame.png",
				meta: { mimeType: "image/png", bytes: 4 },
				source: "generated",
			});
			expect((await t.query(api.studio.queries.getRun, { runId }))?.status).toBe(
				"image_ready",
			);

			const outcome = await t.action(api.studio.actions.generateVideoForRun, {
				runId,
				planId,
				revisionIndex: 0,
			});
			expect(outcome).toBe("generating");
			expect(startVideoJobMock).toHaveBeenCalledWith(
				expect.objectContaining({ modelId: "bytedance/seedance-2.5" }),
				{ webhookUrl: "https://studio.convex.site/webhooks/video" },
			);

			// Deliver the webhook; failure must restore `image_ready`, not `plan_ready`.
			expect((await deliver(t, "job_shloka_wh")).status).toBe(204);
			await t.finishAllScheduledFunctions(vi.runAllTimers);

			const run = await t.query(api.studio.queries.getRun, { runId });
			expect(run?.status).toBe("image_ready");
			expect(run?.lastError).toBe("Safety filter triggered");
			const plan = await t.query(api.studio.queries.getPlan, { runId, planId });
			expect(plan?.lastError).toBe("Safety filter triggered");
		} finally {
			if (previousSiteUrl === undefined) {
				delete process.env.CONVEX_SITE_URL;
			} else {
				process.env.CONVEX_SITE_URL = previousSiteUrl;
			}
			vi.useRealTimers();
		}
	});

	it("drives generateVideoForRun without a webhook and hands off on transient status errors", async () => {
		vi.useFakeTimers();
		const previousSiteUrl = process.env.CONVEX_SITE_URL;
		delete process.env.CONVEX_SITE_URL;
		try {
			startVideoJobMock.mockReset();
			checkVideoJobMock.mockReset();
			downloadVideoOutputMock.mockReset();
			startVideoJobMock.mockResolvedValue({
				provider: "vercel-ai-gateway",
				providerModelId: "bytedance/seedance-2.5",
				jobId: "job_shloka_nowh",
				operationJson: JSON.stringify({ gatewayJobId: "job_shloka_nowh" }),
				providerStatus: "queued",
				warnings: [],
			});
			// First status check in the generate action hits a transient 503;
			// continuation poll then completes it.
			checkVideoJobMock
				.mockRejectedValueOnce(
					Object.assign(new Error("Temporary 503"), { statusCode: 503 }),
				)
				.mockResolvedValueOnce({
					status: "completed",
					output: { kind: "bytes", bytes: new Uint8Array([4, 5]), mediaType: "video/mp4" },
					generationId: "gen_nowh",
					warnings: [],
				});

			const { t, runId, planId } = await createRunWithPlan();
			await t.mutation(internal.studio.internal.commitPlanRevision, {
				...ROOT_TURN,
				planId,
			});

			const outcome = await t.action(api.studio.actions.generateVideoForRun, {
				runId,
				planId,
				revisionIndex: 0,
			});
			expect(outcome).toBe("generating");
			expect(startVideoJobMock).toHaveBeenCalledWith(expect.anything(), {
				webhookUrl: undefined,
			});

			await t.finishAllScheduledFunctions(vi.runAllTimers);
			const plan = await t.query(api.studio.queries.getPlan, { runId, planId });
			expect(plan?.videos).toHaveLength(1);
			const run = await t.query(api.studio.queries.getRun, { runId });
			expect(run?.status).toBe("completed");
		} finally {
			if (previousSiteUrl === undefined) {
				delete process.env.CONVEX_SITE_URL;
			} else {
				process.env.CONVEX_SITE_URL = previousSiteUrl;
			}
			vi.useRealTimers();
		}
	});

	it("recovers plans saved on retired models (Omni / Runway) on regenerate and createPlan", async () => {
		const { t, runId, planId } = await createRunWithPlan();
		await t.mutation(api.studio.mutations.updateDraft, {
			runId,
			plannerPromptSelection: { kind: "default" },
		});
		// Simulate an existing DB plan saved before Omni was dropped.
		await t.run(async (ctx) => {
			await ctx.db.patch(planId, {
				videoParams: {
					modelId: "google/gemini-omni-1.2-flash",
					aspectRatio: "9:16",
					resolution: "360p",
					durationSeconds: 5,
					generateAudio: true,
					generateDuration: false,
				},
			});
		});

		// Creating a new plan must normalize to HappyWan instead of copying the dead model.
		const newPlanId = await t.mutation(api.studio.mutations.createPlan, { runId });
		const newPlan = await t.query(api.studio.queries.getPlan, {
			runId,
			planId: newPlanId,
		});
		expect(newPlan?.videoParams.modelId).toBe("alibaba/happywan");
		expect(newPlan?.videoParams.resolution).toBe("720p");

		// Regenerating the legacy Omni plan itself normalizes and commits cleanly.
		generateTextMock.mockReset();
		generateTextMock.mockResolvedValue({
			output: {
				kind: "single-clip",
				expectedIdealVideoDuration: null,
				imagePrompt: "Warm temple courtyard bathed in dawn light",
				videoScenes: [{ ...SCENE, audio: null }],
				generalVideoInstructions: "No text overlays.",
			},
			warnings: [],
		});
		await t.action(api.studio.actions.planShlokaRun, { runId, planId });
		const regenerated = await t.query(api.studio.queries.getPlan, {
			runId,
			planId,
		});
		expect(regenerated?.status).toBe("ready");
		expect(regenerated?.videoParams.modelId).toBe("alibaba/happywan");
		expect(regenerated?.activeRevision?.lastModelParamsUsed.modelId).toBe(
			"alibaba/happywan",
		);
	});

	it("backfills actualCostUsd in the background when Gateway billing lags webhook completion", async () => {
		vi.useFakeTimers();
		try {
			checkVideoJobMock.mockReset();
			downloadVideoOutputMock.mockReset();
			fetchGenerationCostMock.mockReset();
			checkVideoJobMock.mockResolvedValue({
				status: "completed",
				output: { kind: "bytes", bytes: new Uint8Array([5, 6]), mediaType: "video/mp4" },
				generationId: "gen_lag",
				warnings: [],
			});
			// Initial lookup during finalize misses; first backfill attempt misses;
			// second backfill attempt succeeds with the billed cost.
			fetchGenerationCostMock
				.mockResolvedValueOnce(undefined)
				.mockResolvedValueOnce(undefined)
				.mockResolvedValueOnce(0.1);

			const { t, jobId } = await setupJob({ jobId: "job_cost_lag" });
			expect((await deliver(t, jobId)).status).toBe(204);
			vi.advanceTimersByTime(1000);
			await t.finishInProgressScheduledFunctions();

			// Video is saved immediately without waiting for billing indexing.
			let videos = await galleryVideos(t);
			expect(videos).toHaveLength(1);
			expect(videos[0]?.actualCostUsd).toBeUndefined();

			// Scheduled backfill retries and populates the real cost.
			await t.finishAllScheduledFunctions(vi.runAllTimers);
			videos = await galleryVideos(t);
			expect(videos[0]?.actualCostUsd).toBe(0.1);
			expect(fetchGenerationCostMock).toHaveBeenCalledTimes(3);
		} finally {
			fetchGenerationCostMock.mockReset();
			vi.useRealTimers();
		}
	});

	it("keeps getCachedOpenRouterCatalog as an alias of getCachedVideoCatalog", async () => {
		const t = adminConvex();
		await t.mutation(internal.studio.internal.setCatalogCache, {
			payload: JSON.stringify([{ id: "alibaba/happywan", pricing: {} }]),
			fetchedAt: 12345,
		});
		const primary = await t.query(api.studio.queries.getCachedVideoCatalog, {});
		const alias = await t.query(
			api.studio.queries.getCachedOpenRouterCatalog,
			{},
		);
		expect(alias).toEqual(primary);
		expect(alias?.fetchedAt).toBe(12345);
	});

	it("fails jobs left over from the previous provider instead of polling them", async () => {
		checkVideoJobMock.mockReset();
		const t = adminConvex();
		const runId = await t.mutation(api.studio.mutations.createModelStudioDraft, {
			modelId: "alibaba/happywan",
		});
		const jobRecordId = await t.run(
			async (ctx) =>
				await ctx.db.insert("openRouterVideoJobs", {
					jobId: "legacy-job",
					pollingUrl: "https://legacy.example/videos/legacy-job",
					status: "in_progress",
					modelStudioRunId: runId,
					videoParams: defaultVideoParams("alibaba/happywan"),
					createdAt: Date.now(),
					updatedAt: Date.now(),
				}),
		);
		await t.action(internal.studio.actions.continueVideoPoll, { jobRecordId });
		const job = await t.query(internal.studio.queries.getVideoJobDoc, { jobRecordId });
		expect(job?.status).toBe("failed");
		expect(job?.errorMessage).toMatch(/previous video provider/);
		expect(checkVideoJobMock).not.toHaveBeenCalled();
		expect(await galleryVideos(t)).toHaveLength(0);
	});
});
