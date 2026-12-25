import { describe, expect, it } from "vitest";
import {
	parseGatewaySignatureHeader,
	readBodyWithLimit,
	signGatewayWebhook,
	verifyGatewayWebhookSignature,
	webhookJobId,
} from "./gatewayWebhook";

const SECRET = "test-signing-secret-0123456789abcdef";
const BODY = new TextEncoder().encode(
	'{"type":"video.generation.completed","data":{"jobId":"job_test","modelId":"alibaba/happywan","status":"completed"}}',
);
const T = 1798176259;
// HMAC-SHA256(secret, `${t}.${body}`), computed independently with Python's hmac module.
const EXPECTED_DIGEST =
	"18c08494553005213ebce4677ae04b11344e5dc58e424bc09856aefedd9ae3a7";
const NOW_MS = T * 1000 + 30_000;

describe("Gateway webhook signatures", () => {
	it("matches an independently computed HMAC-SHA256 vector", async () => {
		expect(
			await signGatewayWebhook({ rawBody: BODY, secret: SECRET, timestampSeconds: T }),
		).toBe(`t=${T},v1=${EXPECTED_DIGEST}`);
		expect(
			await verifyGatewayWebhookSignature({
				signatureHeader: `t=${T},v1=${EXPECTED_DIGEST}`,
				rawBody: BODY,
				secret: SECRET,
				nowMs: NOW_MS,
			}),
		).toEqual({ ok: true });
	});

	it("accepts any matching v1 digest (secret rotation)", async () => {
		const header = `t=${T}, v1=${"0".repeat(64)}, v1=${EXPECTED_DIGEST}`;
		expect(
			(
				await verifyGatewayWebhookSignature({
					signatureHeader: header,
					rawBody: BODY,
					secret: SECRET,
					nowMs: NOW_MS,
				})
			).ok,
		).toBe(true);
	});

	it("rejects a tampered body, wrong secret, or stale timestamp", async () => {
		const header = `t=${T},v1=${EXPECTED_DIGEST}`;
		const tampered = new TextEncoder().encode(
			new TextDecoder().decode(BODY).replace("completed", "failed"),
		);
		expect(
			(
				await verifyGatewayWebhookSignature({
					signatureHeader: header,
					rawBody: tampered,
					secret: SECRET,
					nowMs: NOW_MS,
				})
			).ok,
		).toBe(false);
		expect(
			(
				await verifyGatewayWebhookSignature({
					signatureHeader: header,
					rawBody: BODY,
					secret: "other-secret",
					nowMs: NOW_MS,
				})
			).ok,
		).toBe(false);
		expect(
			await verifyGatewayWebhookSignature({
				signatureHeader: header,
				rawBody: BODY,
				secret: SECRET,
				nowMs: (T + 301) * 1000,
			}),
		).toEqual({
			ok: false,
			reason: "Webhook signature timestamp is outside the allowed tolerance.",
		});
	});

	it("rejects missing or malformed headers", async () => {
		for (const header of [
			null,
			"",
			`v1=${EXPECTED_DIGEST}`,
			`t=${T}`,
			`t=abc,v1=${EXPECTED_DIGEST}`,
			`t=${T},t=${T},v1=${EXPECTED_DIGEST}`,
			`t=${T},v1=nothex`,
		]) {
			expect(parseGatewaySignatureHeader(header)).toBeNull();
			expect(
				(
					await verifyGatewayWebhookSignature({
						signatureHeader: header,
						rawBody: BODY,
						secret: SECRET,
						nowMs: NOW_MS,
					})
				).ok,
			).toBe(false);
		}
		expect(
			(
				await verifyGatewayWebhookSignature({
					signatureHeader: `t=${T},v1=${EXPECTED_DIGEST}`,
					rawBody: BODY,
					secret: "",
					nowMs: NOW_MS,
				})
			).ok,
		).toBe(false);
	});
});

describe("webhook payload helpers", () => {
	it("extracts data.jobId", () => {
		expect(webhookJobId(BODY)).toBe("job_test");
		expect(webhookJobId(new TextEncoder().encode("{}"))).toBeNull();
		expect(webhookJobId(new TextEncoder().encode("not json"))).toBeNull();
		expect(
			webhookJobId(new TextEncoder().encode('{"data":{"jobId":42}}')),
		).toBeNull();
	});

	it("reads bodies up to the size limit", async () => {
		const ok = await readBodyWithLimit(
			new Request("https://x.test", { method: "POST", body: BODY }),
		);
		expect(ok && new TextDecoder().decode(ok)).toBe(new TextDecoder().decode(BODY));
		expect(
			await readBodyWithLimit(
				new Request("https://x.test", { method: "POST", body: "x".repeat(65) }),
				64,
			),
		).toBeNull();
	});
});
