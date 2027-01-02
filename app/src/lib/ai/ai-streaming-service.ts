import { streamText } from "ai";
import { aiRateLimiter } from "./ai-rate-limiter";
import { aiCodeValidator } from "./ai-code-validator";
import { getRedisConnection } from "@/lib/queue";
import { isSelfHosted } from "@/lib/feature-flags";
import { safeErrorFields } from "@/lib/log-safe-error";
import { endedEarly } from "@/lib/sre/copilot-regeneration";
import { AI_TOO_LONG_MESSAGE } from "./too-long-message";
import {
  getActualModelName,
  getProviderGenerationOptions,
  getProviderModel,
  validateAIConfiguration,
} from "./ai-provider";

// Idempotency key configuration
const IDEMPOTENCY_KEY_PREFIX = "supercheck:ai:idempotency";

const REPORT_CUT_NOTE = "\n\n_This report was cut because it reached the length limit._";

interface AIStreamRequest {
  prompt: string;
  maxTokens?: number;
  temperature?: number;
  testType?: string;
  // Optional rate limit context
  userId?: string;
  orgId?: string;
  tier?: string;
  // Idempotency key to prevent duplicate requests
  idempotencyKey?: string;
  signal?: AbortSignal;
  // Called exactly once if the stream ends or errors without any content (credit refund hook).
  onNoContent?: () => Promise<void>;
  // A report is still useful when it hits the length limit: it ends with a note. Anything else, a script, ends with an error.
  isReport?: boolean;
}

interface AIStreamResponse {
  stream: ReadableStream;
  model: string;
  cached?: boolean; // True if returned from idempotency cache
}

interface AIUsageLog {
  success: boolean;
  duration: number;
  tokensUsed?: number;
  error?: string;
  model: string;
  testType?: string;
}

// AIProvider type and provider configuration are centralized in ai-provider.ts

export class AIStreamingService {
  /**
   * Validates that the required credentials are configured for the selected provider.
   * Delegates to the shared ai-provider module.
   */
  private static validateConfiguration(): void {
    validateAIConfiguration();
  }

  /**
   * Factory method that returns the appropriate AI model based on AI_PROVIDER env var.
   * Delegates to the shared ai-provider module.
   */
  private static getProviderModel() {
    return getProviderModel();
  }

  private static async checkRateLimit(
    userId?: string,
    orgId?: string,
    tier?: string
  ): Promise<void> {
    // Skip rate limiting in self-hosted mode
    if (isSelfHosted()) {
      return;
    }

    // Check rate limits if we have user/org context
    if (userId || orgId) {
      const result = await aiRateLimiter.checkRateLimit({
        userId,
        orgId,
        tier,
      });

      if (!result.allowed) {
        throw new Error(
          `Rate limit exceeded. Please try again in ${result.retryAfter || 60} seconds.`
        );
      }
    }
  }

  private static getServiceConfiguration() {
    // Configuration optimized for OpenAI models including newer ones like GPT-5
    const baseTimeout = parseInt(process.env.AI_TIMEOUT_MS || "90000"); // Increased default to 90 seconds
    const maxRetries = parseInt(process.env.AI_MAX_RETRIES || "2");
    const temperature = parseFloat(process.env.AI_TEMPERATURE || "0.1");

    // Validate configuration values
    if (isNaN(baseTimeout) || baseTimeout < 10000) {
      console.warn(
        "[AI Streaming Service] Invalid timeout, using default 90000ms"
      );
    }
    if (isNaN(maxRetries) || maxRetries < 1 || maxRetries > 5) {
      console.warn(
        "[AI Streaming Service] Invalid maxRetries, using default 2"
      );
    }
    if (isNaN(temperature) || temperature < 0 || temperature > 2) {
      console.warn(
        "[AI Streaming Service] Invalid temperature, using default 0.1"
      );
    }

    return {
      maxRetries: Math.max(1, Math.min(maxRetries, 5)), // Between 1-5
      temperature: Math.max(0, Math.min(temperature, 2)), // Between 0-2
      timeout: Math.min(Math.max(baseTimeout, 10000), 120000), // Between 10-120 seconds for all OpenAI models
    };
  }

  private static async logAIUsage(usage: AIUsageLog): Promise<void> {
    // Log usage for monitoring and cost tracking
    const logEntry = {
      timestamp: new Date().toISOString(),
      service: "ai-streaming",
      ...usage,
    };

    console.log("[AI Streaming Usage]", logEntry);

    // TODO: Implement proper logging to database/monitoring system
    // await logToDatabase(logEntry);
  }

  /**
   * Generate streaming AI response
   * Returns a ReadableStream that can be consumed by the client
   */
  static async generateStreamingResponse({
    prompt,
    maxTokens = 4000,
    temperature = 0.1,
    testType,
    userId,
    orgId,
    tier,
    idempotencyKey,
    signal,
    onNoContent,
    isReport,
  }: AIStreamRequest): Promise<AIStreamResponse> {
    const startTime = Date.now();

    try {
      // Step 0: Check idempotency key if provided
      if (idempotencyKey) {
        try {
          const redis = await getRedisConnection();
          const cacheKey = `${IDEMPOTENCY_KEY_PREFIX}:${idempotencyKey}`;
          const cached = await redis.get(cacheKey);
          
          if (cached) {
            console.log(`[AI Streaming Service] Returning cached result for idempotency key: ${idempotencyKey.slice(0, 8)}...`);
            // Create a stream from cached content
            const cachedStream = new ReadableStream({
              start(controller) {
                const data = JSON.stringify({ type: "content", content: cached });
                controller.enqueue(new TextEncoder().encode(`data: ${data}\n\n`));
                const doneData = JSON.stringify({ type: "done", cached: true });
                controller.enqueue(new TextEncoder().encode(`data: ${doneData}\n\n`));
                controller.close();
              },
            });
            return {
              stream: cachedStream,
              model: getActualModelName(),
              cached: true,
            };
          }
        } catch (redisError) {
          // Redis failure should not block the request
          console.warn("[AI Streaming Service] Idempotency check failed, proceeding with request:", redisError);
        }
      }

      // Step 1: Validate configuration (API key, etc.)
      this.validateConfiguration();

      // Step 2: Security: Check rate limits before making request
      // Routes consume request limits; the service checks the token budget.
      if (orgId && !isSelfHosted()) {
        const budget = await aiRateLimiter.checkAndTrackTokens(orgId, 0, tier);
        if (!budget.allowed) throw new Error("Rate limit exceeded: hourly token budget");
      } else {
        await this.checkRateLimit(userId, undefined, tier);
      }

      // Step 3: Get universal service configuration
      const config = this.getServiceConfiguration();

      console.log(
        `[AI Streaming Service] Starting stream generation with model: ${getActualModelName()}`
      );
      console.log(
        `[AI Streaming Service] Prompt length: ${prompt.length} characters`
      );
      console.log(
        `[AI Streaming Service] Config: maxTokens=${maxTokens}, temperature=${temperature || config.temperature}, timeout=${config.timeout}ms`
      );


      // Step 4: Create streaming response
      const cancellation = new AbortController();
      const abortSignal = AbortSignal.any([
        cancellation.signal,
        AbortSignal.timeout(config.timeout),
        ...(signal ? [signal] : []),
      ]);
      // `textStream` ends quietly when the provider fails; the error only arrives here.
      let streamError: unknown;
      const result = await streamText({
        model: this.getProviderModel(),
        prompt,
        onError: ({ error }) => { streamError = error; },
        ...getProviderGenerationOptions({
          temperature: temperature || config.temperature,
        }),
        maxRetries: config.maxRetries,
        abortSignal,
        maxOutputTokens: maxTokens,
        onFinish: async ({ totalUsage }) => {
          if (orgId && !isSelfHosted()) {
            await aiRateLimiter.checkAndTrackTokens(orgId, totalUsage.totalTokens ?? 0, tier);
          }
        },
        onAbort: async ({ steps }) => {
          const tokens = steps.reduce((sum, step) => sum + (step.usage.totalTokens ?? 0), 0);
          if (orgId && !isSelfHosted() && tokens > 0) {
            await aiRateLimiter.checkAndTrackTokens(orgId, tokens, tier);
          }
        },
      });

      // Capture the idempotency key and cache key for use in the stream callback
      const cacheIdempotencyKey = idempotencyKey;
      const CACHE_TTL_SECONDS = 300; // 5 minutes

      // Create a custom readable stream that handles the AI response
      let cancelled = false;
      let gotContent = false;
      let noContentSent = false;
      const reportNoContent = async () => {
        if (gotContent || noContentSent || !onNoContent) return;
        noContentSent = true;
        try {
          await onNoContent();
        } catch (e) {
          console.error("[AI Streaming Service] onNoContent failed:", e);
        }
      };
      const stream = new ReadableStream({
        async start(controller) {
          let tooLong = false;
          try {
            let totalTokens = 0;
            let chunkCount = 0;
            let totalContentLength = 0;
            const collectedContent: string[] = []; // Collect content for idempotency caching

            console.log(
              "[AI Streaming Service] Starting to consume text stream..."
            );

            // Stream the text chunks
            for await (const chunk of result.textStream) {
              if (cancelled || signal?.aborted) return;
              if (chunk.length > 0) gotContent = true;
              chunkCount++;
              totalContentLength += chunk.length;
              collectedContent.push(chunk); // Collect for idempotency caching

              // Security: Validate chunk for critical security patterns
              const validation = aiCodeValidator.quickValidate(chunk);
              if (validation.hasIssues) {
                console.warn(
                  "[AI Streaming Service] Security concern in chunk:",
                  validation.issues
                );
                // Log but don't block - full validation happens on final code acceptance
                // Critical issues will be caught in sanitizeCodeOutput before user accepts
              }

              const data = JSON.stringify({
                type: "content",
                content: chunk,
              });
              controller.enqueue(new TextEncoder().encode(`data: ${data}\n\n`));

              // Log progress every 10 chunks
              if (chunkCount % 10 === 0) {
                console.log(
                  `[AI Streaming Service] Streamed ${chunkCount} chunks, ${totalContentLength} characters so far`
                );
              }
            }

            // An answer cut off by a failure is not a complete one: do not report or cache it as done.
            if (streamError) throw streamError;

            console.log(
              `[AI Streaming Service] Stream complete. Total chunks: ${chunkCount}, Total content: ${totalContentLength} characters`
            );

            // Checked before the content: the limit can be used up before any text.
            const finishReason = await result.finishReason;
            if (endedEarly(finishReason)) throw new Error("AI answer was filtered or broken off by the provider");
            tooLong = finishReason === "length";
            if (tooLong && !isReport) throw new Error("AI answer was cut at its length limit");

            // Check if we got any content
            if (chunkCount === 0 || totalContentLength === 0) {
              console.error(
                "[AI Streaming Service] WARNING: No content was generated by the AI model"
              );
              throw new Error(
                "AI model generated no content. This may indicate an issue with the prompt or API configuration."
              );
            }

            if (tooLong) {
              const note = JSON.stringify({ type: "content", content: REPORT_CUT_NOTE });
              controller.enqueue(new TextEncoder().encode(`data: ${note}\n\n`));
            }

            // Get usage information after streaming completes
            const usage = await result.usage;
            // AI SDK v6 LanguageModelUsage type - safely extract token counts
            const usageData = usage as unknown as { 
              promptTokens?: number; 
              completionTokens?: number; 
              totalTokens?: number;
              inputTokens?: number;
              outputTokens?: number;
            } | undefined;
            const promptTokens = usageData?.inputTokens ?? usageData?.promptTokens ?? 0;
            const completionTokens = usageData?.outputTokens ?? usageData?.completionTokens ?? 0;
            totalTokens = usageData?.totalTokens ?? (promptTokens + completionTokens);
            if (cancelled || signal?.aborted) return;

            // Send completion message with metadata
            const duration = Date.now() - startTime;
            const completionData = JSON.stringify({
              type: "done",
              usage: {
                promptTokens,
                completionTokens,
                totalTokens,
              },
              model: getActualModelName(),
              duration,
            });
            controller.enqueue(
              new TextEncoder().encode(`data: ${completionData}\n\n`)
            );

            console.log(
              `[AI Streaming Service] Generation successful in ${duration}ms. Tokens: ${totalTokens}`
            );

            // Log successful usage
            await AIStreamingService.logAIUsage({
              success: true,
              duration,
              tokensUsed: totalTokens,
              model: getActualModelName(),
              testType,
            });

            // Store in idempotency cache if key was provided; a cut answer is not complete
            if (cacheIdempotencyKey && collectedContent.length > 0 && !tooLong) {
              try {
                const redis = await getRedisConnection();
                const cacheKey = `${IDEMPOTENCY_KEY_PREFIX}:${cacheIdempotencyKey}`;
                const fullContent = collectedContent.join('');
                await redis.set(cacheKey, fullContent, 'EX', CACHE_TTL_SECONDS);
                console.log(`[AI Streaming Service] Cached result for idempotency key: ${cacheIdempotencyKey.slice(0, 8)}... (TTL: ${CACHE_TTL_SECONDS}s)`);
              } catch (cacheError) {
                // Cache failure should not affect the response
                console.warn('[AI Streaming Service] Failed to cache idempotency result:', cacheError);
              }
            }

            if (!cancelled && !signal?.aborted) controller.close();
          } catch (error) {
            if (cancelled || signal?.aborted) return;
            const duration = Date.now() - startTime;
            const errorMessage = safeErrorFields(error).message;

            console.error("[AI Streaming Service] Stream error:", errorMessage);
            console.error("[AI Streaming Service] Full error:", safeErrorFields(error));

            // Log failure metrics
            await AIStreamingService.logAIUsage({
              success: false,
              duration,
              error: errorMessage,
              model: getActualModelName(),
              testType,
            });

            // Refund first so a client retrying on end-of-stream cannot hit a stale limit
            await reportNoContent();

            // Send a generic message; provider detail stays in the server logs above
            const errorData = JSON.stringify({
              type: "error",
              error: "AI generation failed. Try again.",
              ...(tooLong && !isReport && { error: AI_TOO_LONG_MESSAGE, code: "too_long" }),
              ...(/\b429\b|rate limit/i.test(errorMessage) && { code: "rate_limit" }),
            });
            controller.enqueue(
              new TextEncoder().encode(`data: ${errorData}\n\n`)
            );
            controller.close();
          } finally {
            await reportNoContent();
          }
        },
        cancel() {
          cancelled = true;
          cancellation.abort();
          void reportNoContent();
        },
      });

      return {
        stream,
        model: getActualModelName(),
      };
    } catch (error) {
      const duration = Date.now() - startTime;
      const errorMessage = safeErrorFields(error).message;

      console.error(
        "[AI Streaming Service] Failed to initialize streaming:",
        errorMessage
      );
      try {
        await onNoContent?.();
      } catch (e) {
        console.error("[AI Streaming Service] onNoContent failed:", e);
      }
      console.error("[AI Streaming Service] Full error:", safeErrorFields(error));

      // Log failure metrics for monitoring
      await this.logAIUsage({
        success: false,
        duration,
        error: errorMessage,
        model: getActualModelName(),
        testType,
      });

      // Map provider-specific errors to standardized Supercheck errors
      if (
        errorMessage.includes("API key") ||
        errorMessage.toLowerCase().includes("not configured") ||
        errorMessage.toLowerCase().includes("invalid api key")
      ) {
        throw new Error("AI_AUTH_ERROR: AI provider credentials are not configured. Please check your environment variables.");
      }

      if (
        errorMessage.includes("401") ||
        errorMessage.toLowerCase().includes("unauthorized")
      ) {
        throw new Error("AI_AUTH_ERROR: Invalid API credentials");
      }

      if (errorMessage.includes("429") || errorMessage.toLowerCase().includes("rate limit")) {
        throw new Error("AI_RATE_LIMIT: Provider rate limit exceeded");
      }

      if (
        errorMessage.toLowerCase().includes("timeout") ||
        errorMessage.toLowerCase().includes("timed out") ||
        (error instanceof Error && error.name === "AbortError")
      ) {
        throw new Error("AI_TIMEOUT: Request timed out");
      }

      // Re-throw with sanitized error message for other errors
      const sanitizedMessage = errorMessage.replace(/api[_\s]*key/gi, "[REDACTED]");
      throw new Error(`AI_FIX_ERROR: ${sanitizedMessage}`);
    }
  }
}
