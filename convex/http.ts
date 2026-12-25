import { httpRouter } from "convex/server";
import { internal } from "./_generated/api";
import { env, httpAction } from "./_generated/server";
import { requireAdmin } from "./lib/auth";
import {
	GATEWAY_SIGNATURE_HEADER,
	readBodyWithLimit,
	VIDEO_WEBHOOK_PATH,
	verifyGatewayWebhookSignature,
	webhookJobId,
} from "./lib/gatewayWebhook";

const http = httpRouter();

function mediaCorsHeaders() {
	const origin = env.VIDEO_APP_ORIGIN?.trim();
	const headers: Record<string, string> = {
		"Access-Control-Allow-Methods": "GET, OPTIONS",
		"Access-Control-Allow-Headers": "Authorization, Content-Type, Range",
		"Access-Control-Expose-Headers":
			"Content-Length, Content-Type, Content-Range",
		"Access-Control-Max-Age": "86400",
		Vary: "Origin",
	};
	if (origin) {
		headers["Access-Control-Allow-Origin"] = origin;
	}
	return headers;
}

function corsResponse(body: BodyInit | null, init: ResponseInit = {}) {
	const headers = new Headers(init.headers);
	for (const [key, value] of Object.entries(mediaCorsHeaders())) {
		headers.set(key, value);
	}
	return new Response(body, { ...init, headers });
}

function authorizationFailureResponse(error: unknown) {
	const message = error instanceof Error ? error.message : "Unauthorized";
	const status = message === "Not authenticated." ? 401 : 403;
	return corsResponse(message, { status });
}

http.route({
	path: "/studio/media",
	method: "OPTIONS",
	handler: httpAction(async () => {
		return corsResponse(null, { status: 204 });
	}),
});

http.route({
	path: "/studio/media",
	method: "GET",
	handler: httpAction(async (ctx, request) => {
		try {
			await requireAdmin(ctx);
		} catch (error) {
			return authorizationFailureResponse(error);
		}

		const url = new URL(request.url);
		const objectKey = url.searchParams.get("objectKey");
		if (!objectKey) {
			return corsResponse("Missing objectKey", { status: 400 });
		}
		if (!objectKey.startsWith("studio/") || objectKey.includes("..")) {
			return corsResponse("Invalid object key", { status: 400 });
		}

		const allowed = await ctx.runQuery(
			internal.studio.queries.objectKeyInGallery,
			{ objectKey },
		);
		if (!allowed) {
			return corsResponse("Not found", { status: 404 });
		}

		const signedUrl = await ctx.runAction(
			internal.studio.r2.createInternalReadUrl,
			{ objectKey },
		);
		const upstream = await fetch(signedUrl);
		if (!upstream.ok || !upstream.body) {
			return corsResponse(`Upstream fetch failed (${upstream.status})`, {
				status: upstream.status === 404 ? 404 : 502,
			});
		}

		const headers = new Headers(mediaCorsHeaders());
		headers.set(
			"Content-Type",
			upstream.headers.get("Content-Type") ?? "application/octet-stream",
		);
		const contentLength = upstream.headers.get("Content-Length");
		if (contentLength) {
			headers.set("Content-Length", contentLength);
		}
		const contentRange = upstream.headers.get("Content-Range");
		if (contentRange) {
			headers.set("Content-Range", contentRange);
		}
		headers.set("Cache-Control", "private, max-age=300");

		return new Response(upstream.body, {
			status: 200,
			headers,
		});
	}),
});

/**
 * Vercel AI Gateway async-video webhook. The Gateway POSTs a signed
 * `video.generation.{completed,failed,cancelled}` event (no video bytes) to
 * the `webhookUrl` given at submit time. Verify it against the job's own
 * signing secret, then schedule an action that re-checks the job with the
 * authenticated status API and stores the result. Must answer within 10s;
 * non-2xx responses are retried by the Gateway, and the polling fallback
 * finishes the job even if every delivery is lost.
 */
http.route({
	path: VIDEO_WEBHOOK_PATH,
	method: "POST",
	handler: httpAction(async (ctx, request) => {
		const rawBody = await readBodyWithLimit(request);
		if (!rawBody) {
			return new Response("Payload too large", { status: 413 });
		}
		const jobId = webhookJobId(rawBody);
		if (!jobId) {
			return new Response("Missing data.jobId", { status: 400 });
		}
		const job = await ctx.runQuery(
			internal.studio.queries.getVideoJobWebhookTarget,
			{ jobId },
		);
		if (!job) {
			// Possibly delivered before the job record was written — let the
			// Gateway retry; polling covers it either way.
			return new Response("Unknown job", { status: 404 });
		}
		if (
			job.status === "completed" ||
			job.status === "failed" ||
			job.status === "cancelled" ||
			job.status === "expired"
		) {
			// Already terminal (its signing secret has been cleared). Ack with 204
			// so late Gateway retries stop cleanly without doing any work.
			return new Response(null, { status: 204 });
		}
		if (!job.webhookSigningSecret) {
			return new Response("Webhook not enabled for this job", { status: 401 });
		}
		const verification = await verifyGatewayWebhookSignature({
			signatureHeader: request.headers.get(GATEWAY_SIGNATURE_HEADER),
			rawBody,
			secret: job.webhookSigningSecret,
		});
		if (!verification.ok) {
			return new Response(verification.reason, { status: 401 });
		}
		await ctx.scheduler.runAfter(
			0,
			internal.studio.actions.handleVideoJobWebhook,
			{ jobRecordId: job.jobRecordId },
		);
		return new Response(null, { status: 204 });
	}),
});

export default http;
