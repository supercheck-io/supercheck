/**
 * Webhook Delivery Service
 *
 * Handles robust webhook delivery with:
 * - Exponential backoff retry logic
 * - Request timeout protection
 * - Security validation (HMAC signature)
 * - Failure tracking and quarantine
 * - Rate limiting protection
 */

import crypto from "crypto";
import { fetchPublicEndpoint } from "@/lib/sre/connectors/pinned-fetch";
import { validateWebhookUrlString } from "@/lib/url-validator";

export type WebhookEvent = {
  type: "incident.created" | "incident.updated" | "incident.resolved";
  timestamp: string;
  incident_update_id?: string;
  statusPageId: string;
  incident: {
    id: string;
    name: string;
    status: string;
    impact: string;
    body: string;
  };
};

/** One closing event sent when a status page is taken offline. */
export type StatusPageClosedEvent = {
  type: "status_page.unpublished";
  timestamp: string;
  statusPageId: string;
  message: string;
};

export type WebhookDeliveryResult = {
  success: boolean;
  statusCode?: number;
  error?: string;
  retriesAttempted: number;
};

export type WebhookVerificationEvent = {
  type: "supercheck.webhook.verification";
  token: string;
  statusPageId: string;
  createdAt: string;
  /** Signing secret, present for a new subscription, a rotation or a resent challenge; it reaches the endpoint and nobody else. */
  signingSecret?: string;
};

export type WebhookVerificationResult = {
  success: boolean;
  statusCode?: number;
  error?: string;
};

/**
 * Webhook delivery configuration
 */
const WEBHOOK_CONFIG = {
  // Max number of retry attempts
  MAX_RETRIES: 3,
  // Initial delay in milliseconds (will exponentially increase)
  INITIAL_DELAY_MS: 1000,
  // Maximum delay between retries
  MAX_DELAY_MS: 60000,
  // Request timeout
  TIMEOUT_MS: 10000,
  // Acceptable HTTP status codes for success
  SUCCESS_STATUS_CODES: [200, 201, 202, 204],
  // Failure threshold before quarantining
  FAILURE_THRESHOLD: 10,
};

/**
 * Generate HMAC-SHA256 signature for webhook payload
 * Allows webhook recipient to verify the authenticity of the request
 */
export function generateWebhookSignature(
  payload: string,
  secret: string,
): string {
  return crypto.createHmac("sha256", secret).update(payload).digest("hex");
}

/**
 * Verify webhook signature
 */
export function verifyWebhookSignature(
  payload: string,
  signature: string,
  secret: string,
): boolean {
  const expectedSignature = generateWebhookSignature(payload, secret);
  // Use timing-safe comparison to prevent timing attacks
  if (!/^[a-f0-9]{64}$/i.test(signature)) return false;
  return crypto.timingSafeEqual(
    Buffer.from(signature),
    Buffer.from(expectedSignature),
  );
}

/**
 * Deliver webhook to endpoint with retry logic
 *
 * @param endpoint - Webhook URL to deliver to
 * @param event - Webhook event payload
 * @param secret - Secret for HMAC signature (required for security)
 * @returns Result of delivery attempt
 */
export async function deliverWebhook(
  endpoint: string,
  event: WebhookEvent | StatusPageClosedEvent,
  secret: string,
): Promise<WebhookDeliveryResult> {
  // Validate endpoint URL
  const endpointValidation = validateWebhookUrlString(endpoint);
  if (!endpointValidation.valid) {
    return {
      success: false,
      error: endpointValidation.error ?? "Invalid webhook endpoint URL",
      retriesAttempted: 0,
    };
  }

  // Validate secret
  if (!secret || secret.length < 8) {
    return {
      success: false,
      error: "Webhook secret must be at least 8 characters",
      retriesAttempted: 0,
    };
  }

  const payload = JSON.stringify(event);
  const signature = generateWebhookSignature(payload, secret);

  let lastError: string | undefined;
  let lastStatusCode: number | undefined;

  // Retry loop with exponential backoff
  for (let attempt = 0; attempt <= WEBHOOK_CONFIG.MAX_RETRIES; attempt++) {
    try {
      const response = await fetchPublicEndpoint(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          // Include signature for verification
          "X-Webhook-Signature": `sha256=${signature}`,
          // Include event type for filtering
          "X-Webhook-Event": event.type,
          // Include timestamp for replay protection
          "X-Webhook-Timestamp": event.timestamp,
          // User-Agent for identification
          "User-Agent": "Supercheck/1.0 (Webhook Delivery)",
        },
        body: payload,
        signal: AbortSignal.timeout(WEBHOOK_CONFIG.TIMEOUT_MS),
      });

      lastStatusCode = response.status;

      // Check if response was successful
      if (WEBHOOK_CONFIG.SUCCESS_STATUS_CODES.includes(response.status)) {
        return {
          success: true,
          statusCode: response.status,
          retriesAttempted: attempt,
        };
      }

      // Non-success status code
      lastError = `HTTP ${response.status}`;

      // Don't retry on 4xx errors (client errors) unless it's 429 (rate limit)
      if (
        response.status >= 400 &&
        response.status < 500 &&
        response.status !== 429
      ) {
        return {
          success: false,
          statusCode: response.status,
          error: lastError,
          retriesAttempted: attempt,
        };
      }
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : "Unknown error";
      lastError = errorMessage;

      // Check if this is a timeout or network error that should be retried
      if (
        errorMessage.includes("timeout") ||
        errorMessage.includes("ECONNREFUSED") ||
        errorMessage.includes("ENOTFOUND")
      ) {
        // Retryable error, continue to next attempt
      } else {
        // Non-retryable error
        return {
          success: false,
          error: lastError,
          retriesAttempted: attempt,
        };
      }
    }

    // If not the last attempt, wait before retrying
    if (attempt < WEBHOOK_CONFIG.MAX_RETRIES) {
      const delayMs = Math.min(
        WEBHOOK_CONFIG.INITIAL_DELAY_MS * Math.pow(2, attempt),
        WEBHOOK_CONFIG.MAX_DELAY_MS,
      );

      // Add jitter to prevent thundering herd
      const jitter = Math.random() * 0.1 * delayMs;
      await new Promise((resolve) => setTimeout(resolve, delayMs + jitter));
    }
  }

  // All retries exhausted
  return {
    success: false,
    statusCode: lastStatusCode,
    error: `Failed after ${WEBHOOK_CONFIG.MAX_RETRIES + 1} attempts. Last error: ${lastError}`,
    retriesAttempted: WEBHOOK_CONFIG.MAX_RETRIES + 1,
  };
}

/**
 * Prove that a webhook subscriber controls its endpoint before any incident
 * notification is delivered. The endpoint returns the token in the
 * `x-supercheck-verification` header or a JSON `challenge` field.
 */
export async function sendWebhookVerificationChallenge(
  endpoint: string,
  event: WebhookVerificationEvent,
  /** The receiver's current secret. A rotation challenge is signed with it so the receiver can tell it is genuine. */
  signingKey?: string,
): Promise<WebhookVerificationResult> {
  const endpointValidation = validateWebhookUrlString(endpoint);
  if (!endpointValidation.valid) {
    return {
      success: false,
      error: endpointValidation.error ?? "Invalid webhook endpoint URL",
    };
  }

  try {
    const body = JSON.stringify(event);
    const response = await fetchPublicEndpoint(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "Supercheck/1.0 (Webhook Verification)",
        ...(signingKey ? { "X-Webhook-Signature": `sha256=${generateWebhookSignature(body, signingKey)}` } : {}),
      },
      body,
      signal: AbortSignal.timeout(WEBHOOK_CONFIG.TIMEOUT_MS),
    }, 4096);

    if (response.status < 200 || response.status >= 300) {
      return {
        success: false,
        statusCode: response.status,
        error: `HTTP ${response.status}`,
      };
    }

    if (response.headers.get("x-supercheck-verification") === event.token) {
      return { success: true, statusCode: response.status };
    }

    const echoed: unknown = await response.json().catch(() => null);
    if (
      echoed &&
      typeof echoed === "object" &&
      "challenge" in echoed &&
      echoed.challenge === event.token
    ) {
      return { success: true, statusCode: response.status };
    }

    return {
      success: false,
      statusCode: response.status,
      error:
        "Endpoint responded but did not echo the verification token. Return it in the x-supercheck-verification header or a JSON challenge field.",
    };
  } catch (error) {
    return {
      success: false,
      error:
        error instanceof Error
          ? error.message
          : "Webhook verification request failed",
    };
  }
}

/**
 * Should subscriber be quarantined based on failure count?
 */
export function shouldQuarantine(failureCount: number): boolean {
  return failureCount >= WEBHOOK_CONFIG.FAILURE_THRESHOLD;
}

/**
 * Get human-readable webhook event description
 */
export function getWebhookEventDescription(event: WebhookEvent): string {
  const descriptions = {
    "incident.created": `New incident: ${event.incident.name}`,
    "incident.updated": `Incident update: ${event.incident.name}`,
    "incident.resolved": `Incident resolved: ${event.incident.name}`,
  };
  return descriptions[event.type];
}
