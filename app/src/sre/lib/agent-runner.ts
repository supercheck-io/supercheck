import { withOptionalArguments } from "@/sre/tools/optional-arguments";
import { streamText, stepCountIs, type LanguageModel, type ToolSet } from "ai";

import { getActualModelName, getProviderModel, validateAIConfiguration } from "@/lib/ai/ai-provider";
import { assertSreDailyTokenLimit, recordSreTokenUsage } from "@/lib/sre/sre-daily-token-limit";
import { isSreEnabled } from "./feature-gates";
import { safeErrorFields } from "@/lib/log-safe-error";
import { logger } from "@/lib/logger/index";
import { assertSreAgentPromptWithinBudget, resolveSreAgentBudget, type SreAgentBudgetInput } from "./budget-manager";

export type SreAgentRunEvent = {
  modelId: string;
  stepIndex: number;
  elapsedMs: number;
  event: unknown;
};

export type RunSreAgentInput<TTools extends ToolSet = ToolSet> = {
  system: string;
  prompt: string;
  tools?: TTools;
  budget?: SreAgentBudgetInput;
  model?: LanguageModel;
  validateConfiguration?: boolean;
  onStepFinish?: (event: SreAgentRunEvent) => void | Promise<void>;
  /** When set, the run is refused over the organization daily token limit and its usage is counted. */
  organizationId?: string;
  /** Aborts the run early, for example when the requesting client disconnects. */
  abortSignal?: AbortSignal;
  /** Forbid tools on the last step so a capped run still ends with an answer. */
  finalStepWithoutTools?: boolean;
  /** Added to the system prompt on that last step, in the caller's wording. */
  finalStepNotice?: string;
};

export type SreAgentUsage = {
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
};

export class SreAgentEmptyResponseError extends Error {
  constructor(readonly finishReason: string, readonly usage?: SreAgentUsage) {
    super(
      `SRE agent returned no report (finish reason: ${finishReason || "unknown"})`,
    );
    this.name = "SreAgentEmptyResponseError";
  }
}

export class SreAgentIncompleteResponseError extends Error {
  /** What the model wrote before it was cut off. Never a finished report; the chat may show it as partial. */
  declare readonly text: string;
  constructor(readonly finishReason: string, readonly usage?: SreAgentUsage, text = "") {
    super(`SRE agent did not complete successfully (${finishReason})`);
    this.name = "SreAgentIncompleteResponseError";
    // Not enumerable: the logger prints every enumerable field of an error.
    Object.defineProperty(this, "text", { value: text });
  }
}

export async function runSreAgent<TTools extends ToolSet = ToolSet>(input: RunSreAgentInput<TTools>) {
  if (!isSreEnabled()) throw new Error("Copilot is disabled");
  const budget = resolveSreAgentBudget(input.budget);
  const prompt = input.prompt.trim();
  const system = input.system.trim();

  assertSreAgentPromptWithinBudget(`${system}\n\n${prompt}`, budget);

  if (input.validateConfiguration !== false && !input.model) {
    validateAIConfiguration();
  }

  if (input.organizationId) await assertSreDailyTokenLimit(input.organizationId);

  const startedAt = Date.now();
  let stepIndex = 0;
  let stepLimitReached = false;
  const modelId = getActualModelName();
  const abortSignal = AbortSignal.any([
    AbortSignal.timeout(budget.timeoutMs),
    ...(input.abortSignal ? [input.abortSignal] : []),
  ]);
  const result = streamText({
    model: input.model ?? getProviderModel(),
    system,
    prompt,
    tools: input.tools ? withOptionalArguments(input.tools) : undefined,
    stopWhen: stepCountIs(budget.maxSteps),
    ...(input.finalStepWithoutTools
      ? {
          prepareStep: ({ stepNumber }: { stepNumber: number }) =>
            {
              if (stepNumber !== budget.maxSteps - 1) return undefined;
              // Reaching the last step of a multi-step budget means every earlier step used tools.
              stepLimitReached = stepNumber > 0;
              return {
                toolChoice: "none" as const,
                ...(input.finalStepNotice ? { system: `${system}\n\n${input.finalStepNotice}` } : {}),
              };
            },
        }
      : {}),
    maxOutputTokens: budget.maxOutputTokens,
    abortSignal,
    // The SDK's default prints the raw error, which holds the whole prompt.
    onError: ({ error }) => logger.error({ module: "sre-agent", modelId, error: safeErrorFields(error) }, "SRE model call failed"),
    onStepFinish: async (event) => {
      stepIndex += 1;
      // Record counts only, never prompts, evidence, tool arguments, or responses.
      // Includes specialist calls and completed steps of subsequently failed runs.
      logger.info({
        module: "sre-agent-usage",
        modelId,
        stepIndex,
        elapsedMs: Date.now() - startedAt,
        inputTokens: event.usage.inputTokens ?? null,
        outputTokens: event.usage.outputTokens ?? null,
        totalTokens: event.usage.totalTokens ?? null,
        finishReason: event.finishReason,
      }, "SRE model step usage");
      if (input.organizationId) await recordSreTokenUsage(input.organizationId, event.usage);
      await input.onStepFinish?.({
        modelId,
        stepIndex,
        elapsedMs: Date.now() - startedAt,
        event,
      });
    },
  });

  const [text, finishReason, usage] = await Promise.all([
    result.text,
    result.finishReason,
    result.totalUsage,
  ]);
  // Streams can resolve partial text after a provider error or cancellation.
  // Such output must not become a completed, billable investigation.
  abortSignal.throwIfAborted();
  const runUsage: SreAgentUsage = {
    inputTokens: usage.inputTokens ?? null,
    outputTokens: usage.outputTokens ?? null,
    totalTokens: usage.totalTokens ?? null,
  };
  // A token limit, content filter, or exhausted tool budget leaves a partial
  // report. Only a normal completion may become a completed investigation.
  if (finishReason !== "stop") {
    throw new SreAgentIncompleteResponseError(finishReason, runUsage, text.trim());
  }
  const normalizedText = text.trim();
  if (!normalizedText) {
    throw new SreAgentEmptyResponseError(finishReason, runUsage);
  }

  return {
    modelId,
    text: normalizedText,
    usage: runUsage,
    finishReason,
    stepLimitReached,
  };
}
