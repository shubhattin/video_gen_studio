import { OPENROUTER_APP_HEADERS } from "./appInfo";
/**
 * OpenRouter async video API client — used only for Gemini Omni, which Vercel
 * AI Gateway serves as a language model, not as a video model.
 * Method: POST /api/v1/videos → poll GET /api/v1/videos/{jobId} → download unsigned_urls.
 * Polling / continuation is driven by the shared job loop in studio/actions.ts.
 */

const OPENROUTER_BASE = "https://openrouter.ai/api/v1";

export type OpenRouterVideoStatus =
	| "pending"
	| "in_progress"
	| "completed"
	| "failed"
	| "cancelled"
	| "expired";

export type OpenRouterFrameImage = {
	type: "image_url";
	image_url: { url: string };
	frame_type: "first_frame" | "last_frame";
};

export type OpenRouterInputReference = {
	type: "image_url";
	image_url: { url: string };
};

export type OpenRouterVideoSubmitBody = {
	model: string;
	prompt: string;
	duration?: number;
	resolution?: string;
	aspect_ratio?: string;
	generate_audio?: boolean;
	seed?: number;
	frame_images?: OpenRouterFrameImage[];
	input_references?: OpenRouterInputReference[];
	provider?: {
		options?: Record<string, { parameters?: Record<string, unknown> }>;
	};
};

export type OpenRouterVideoJob = {
	id: string;
	polling_url: string;
	status: OpenRouterVideoStatus;
	generation_id?: string;
	unsigned_urls?: string[];
	error?: string;
	usage?: { cost?: number | null; is_byok?: boolean };
};

function authHeaders(apiKey: string): HeadersInit {
	return {
		Authorization: `Bearer ${apiKey}`,
		"Content-Type": "application/json",
		...OPENROUTER_APP_HEADERS,
	};
}

async function parseError(response: Response): Promise<string> {
	const text = await response.text();
	try {
		const json = JSON.parse(text) as {
			error?: { message?: string } | string;
		};
		if (typeof json.error === "string") {
			return json.error;
		}
		if (json.error?.message) {
			return json.error.message;
		}
	} catch {
		/* fall through */
	}
	return text || `OpenRouter HTTP ${response.status}`;
}

export async function submitOpenRouterVideoJob(
	apiKey: string,
	body: OpenRouterVideoSubmitBody,
): Promise<OpenRouterVideoJob> {
	const response = await fetch(`${OPENROUTER_BASE}/videos`, {
		method: "POST",
		headers: authHeaders(apiKey),
		body: JSON.stringify(body),
	});
	if (!response.ok) {
		throw new Error(await parseError(response));
	}
	return (await response.json()) as OpenRouterVideoJob;
}

export async function pollOpenRouterVideoJob(
	apiKey: string,
	job: Pick<OpenRouterVideoJob, "id" | "polling_url">,
	options?: { signal?: AbortSignal },
): Promise<OpenRouterVideoJob> {
	const pollingUrl = job.polling_url.startsWith("http")
		? job.polling_url
		: new URL(job.polling_url, OPENROUTER_BASE).toString();
	const response = await fetch(pollingUrl, {
		headers: authHeaders(apiKey),
		signal: options?.signal,
	});
	if (!response.ok) {
		throw new Error(await parseError(response));
	}
	return (await response.json()) as OpenRouterVideoJob;
}

/** Where a completed job's video is downloaded from (needs the API key). */
export function openRouterVideoDownloadUrl(job: OpenRouterVideoJob): string {
	return (
		job.unsigned_urls?.[0] ?? `${OPENROUTER_BASE}/videos/${job.id}/content?index=0`
	);
}
