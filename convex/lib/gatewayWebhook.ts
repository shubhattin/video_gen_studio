/**
 * Vercel AI Gateway webhook verification (async video jobs).
 *
 * Mirrors `verifyGatewayWebhook` from `@ai-sdk/gateway` ≥ 4.0.179: the
 * `x-ai-gateway-signature` header is `t=<unix seconds>,v1=<hex digest>` where
 * the digest is HMAC-SHA256(secret, `${t}.${rawBody}`) and the secret is the
 * per-job `providerMetadata.gateway.asyncJob.webhookSigningSecret` returned by
 * `experimental_startVideo`. Implemented here with Web Crypto so it runs in the
 * Convex default (V8) runtime used by HTTP actions.
 *
 * Payload: `{ type: "video.generation.completed" | ".failed" | ".cancelled",
 * data: { jobId, modelId, status, … } }` — it never carries the video itself,
 * so the receiver only uses it as a trigger to re-check the job status.
 */

/** Convex HTTP route the Gateway calls (`${CONVEX_SITE_URL}${VIDEO_WEBHOOK_PATH}`). */
export const VIDEO_WEBHOOK_PATH = "/webhooks/video";
export const GATEWAY_SIGNATURE_HEADER = "x-ai-gateway-signature";
export const GATEWAY_WEBHOOK_MAX_AGE_SECONDS = 300;
export const GATEWAY_WEBHOOK_MAX_BODY_BYTES = 64 * 1024;

export type GatewayWebhookVerification =
	| { ok: true }
	| { ok: false; reason: string };

type Bytes = Uint8Array<ArrayBuffer>;
type ParsedSignature = { timestampRaw: string; timestamp: number; digests: Bytes[] };

export function parseGatewaySignatureHeader(
	header: string | null | undefined,
): ParsedSignature | null {
	if (!header?.trim()) return null;
	let timestampRaw: string | undefined;
	const digests: Bytes[] = [];
	for (const part of header.split(",")) {
		const trimmed = part.trim();
		const eq = trimmed.indexOf("=");
		if (eq <= 0) return null;
		const key = trimmed.slice(0, eq).trim();
		const value = trimmed.slice(eq + 1).trim();
		if (key === "t") {
			if (timestampRaw !== undefined || !/^\d+$/.test(value)) return null;
			timestampRaw = value;
		} else if (key === "v1" && /^[0-9a-fA-F]{64}$/.test(value)) {
			digests.push(hexToBytes(value));
		}
	}
	if (timestampRaw === undefined || digests.length === 0) return null;
	const timestamp = Number(timestampRaw);
	if (!Number.isSafeInteger(timestamp)) return null;
	return { timestampRaw, timestamp, digests };
}

function hexToBytes(hex: string): Bytes {
	const bytes = new Uint8Array(hex.length / 2);
	for (let i = 0; i < bytes.length; i++) {
		bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	}
	return bytes;
}

async function hmacKey(secret: string, usage: "sign" | "verify") {
	return await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		[usage],
	);
}

function signedMessage(timestampRaw: string, rawBody: Uint8Array): Bytes {
	const prefix = new TextEncoder().encode(`${timestampRaw}.`);
	const message = new Uint8Array(prefix.length + rawBody.length);
	message.set(prefix, 0);
	message.set(rawBody, prefix.length);
	return message;
}

/** Verify a webhook delivery against the job's signing secret. */
export async function verifyGatewayWebhookSignature(args: {
	signatureHeader: string | null | undefined;
	rawBody: Uint8Array;
	secret: string;
	nowMs?: number;
	maxAgeSeconds?: number;
}): Promise<GatewayWebhookVerification> {
	if (!args.secret) {
		return { ok: false, reason: "No signing secret for this job." };
	}
	const parsed = parseGatewaySignatureHeader(args.signatureHeader);
	if (!parsed) {
		return {
			ok: false,
			reason: `Missing or malformed ${GATEWAY_SIGNATURE_HEADER} header.`,
		};
	}
	const key = await hmacKey(args.secret, "verify");
	const message = signedMessage(parsed.timestampRaw, args.rawBody);
	let valid = false;
	for (const digest of parsed.digests) {
		// crypto.subtle.verify compares in constant time.
		if (await crypto.subtle.verify("HMAC", key, digest, message)) {
			valid = true;
			break;
		}
	}
	if (!valid) {
		return { ok: false, reason: "Invalid webhook signature." };
	}
	const nowSeconds = (args.nowMs ?? Date.now()) / 1000;
	const maxAge = args.maxAgeSeconds ?? GATEWAY_WEBHOOK_MAX_AGE_SECONDS;
	if (Math.abs(nowSeconds - parsed.timestamp) > maxAge) {
		return {
			ok: false,
			reason: "Webhook signature timestamp is outside the allowed tolerance.",
		};
	}
	return { ok: true };
}

/** Produce a signature header (tests and local tooling). */
export async function signGatewayWebhook(args: {
	rawBody: Uint8Array;
	secret: string;
	timestampSeconds: number;
}): Promise<string> {
	const timestampRaw = String(Math.floor(args.timestampSeconds));
	const key = await hmacKey(args.secret, "sign");
	const digest = new Uint8Array(
		await crypto.subtle.sign(
			"HMAC",
			key,
			signedMessage(timestampRaw, args.rawBody),
		),
	);
	const hex = Array.from(digest, (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
	return `t=${timestampRaw},v1=${hex}`;
}

/** Read a request body, refusing anything over `maxBytes`. */
export async function readBodyWithLimit(
	request: Request,
	maxBytes = GATEWAY_WEBHOOK_MAX_BODY_BYTES,
): Promise<Uint8Array | null> {
	const declared = request.headers.get("content-length")?.trim();
	if (declared && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
		return null;
	}
	if (!request.body) return new Uint8Array(0);
	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel().catch(() => undefined);
				return null;
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	const body = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		body.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return body;
}

/** Pull `data.jobId` out of an (as yet unverified) webhook payload. */
export function webhookJobId(rawBody: Uint8Array): string | null {
	try {
		const parsed: unknown = JSON.parse(new TextDecoder().decode(rawBody));
		if (!parsed || typeof parsed !== "object") return null;
		const data = (parsed as { data?: unknown }).data;
		if (!data || typeof data !== "object") return null;
		const jobId = (data as { jobId?: unknown }).jobId;
		return typeof jobId === "string" && jobId.length > 0 && jobId.length <= 200
			? jobId
			: null;
	} catch {
		return null;
	}
}
