/** @jest-environment node */
import { getOpenRouterRequestBody, getActualModelName, getAIProvider, getProviderModel, getProviderGenerationOptions, isAIProviderConfigured, validateAIConfiguration } from "./ai-provider";

describe("getProviderGenerationOptions", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.AI_PROVIDER;
    delete process.env.AI_MODEL;
    delete process.env.DEEPSEEK_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
    delete process.env.AZURE_INCLUDE_TEMPERATURE;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it("passes temperature for legacy OpenAI models", () => {
    process.env.AI_PROVIDER = "openai";
    process.env.AI_MODEL = "gpt-4o-mini";

    expect(getProviderGenerationOptions({ temperature: 0.2 })).toEqual({
      temperature: 0.2,
    });
  });

  it("treats an empty AI_MODEL (the Compose default) as unset", () => {
    process.env.AI_MODEL = "";
    expect(getActualModelName()).toBe("gpt-6-luna");
    process.env.AI_PROVIDER = "openrouter";
    expect(getActualModelName()).toBe("deepseek/deepseek-v4.1-flash-1214");
  });

  it("defaults to Luna Responses and omits temperature", () => {
    expect(getActualModelName()).toBe("gpt-6-luna");
    expect(getProviderModel()).toMatchObject({ modelId: "gpt-6-luna", provider: "openai.responses" });
    expect(getProviderGenerationOptions({ temperature: 0.2 })).toEqual({});
  });

  it("preserves explicit model overrides", () => {
    process.env.AI_MODEL = "gpt-4o-mini";
    expect(getActualModelName()).toBe("gpt-4o-mini");
    expect(getProviderModel()).toMatchObject({ modelId: "gpt-4o-mini" });
  });

  it("requires a DeepSeek key without falling back to OpenAI", () => {
    process.env.AI_PROVIDER = "deepseek";
    expect(getActualModelName()).toBe("deepseek-flash");
    expect(() => validateAIConfiguration()).toThrow("DEEPSEEK_API_KEY");
    expect(() => getProviderModel()).toThrow("DEEPSEEK_API_KEY");
    process.env.DEEPSEEK_API_KEY = "   ";
    expect(() => validateAIConfiguration()).toThrow("DEEPSEEK_API_KEY");
  });

  it("selects DeepSeek Chat Completions only when configured", () => {
    process.env.AI_PROVIDER = "deepseek";
    process.env.DEEPSEEK_API_KEY = "test-deepseek-key";
    expect(() => validateAIConfiguration()).not.toThrow();
    expect(getProviderModel()).toMatchObject({ modelId: "deepseek-flash", provider: "deepseek.chat" });
  });

  it.each(["doGenerate", "doStream"] as const)("sends Luna's compatible %s payload", async (method) => {
    process.env.OPENAI_API_KEY = "sk-test-key";
    const fetchMock = jest.spyOn(globalThis, "fetch").mockRejectedValue(new Error("captured"));
    try {
      const model = getProviderModel();
      if (typeof model === "string") throw new Error("Expected model adapter");
      await expect(model[method]({
        prompt: [
          { role: "user", content: [{ type: "text", text: "test" }] },
          { role: "assistant", content: [{ type: "text", text: "previous step", providerOptions: { openai: { itemId: "msg_unstored" } } }] },
        ],
        maxOutputTokens: 100,
        tools: [{ type: "function", name: "testTool", inputSchema: { type: "object", properties: {} } }],
      })).rejects.toThrow();
      expect(new URL(String(fetchMock.mock.calls[0][0])).pathname).toBe("/v1/responses");
      const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
      expect(body).toMatchObject({ model: "gpt-6-luna", reasoning: { effort: "none" }, store: false, max_output_tokens: 100 });
      expect(body.temperature).toBeUndefined();
      expect(body.tools[0].name).toBe("testTool");
      expect(body.input).toEqual(expect.arrayContaining([
        expect.objectContaining({ role: "assistant", content: expect.arrayContaining([
          expect.objectContaining({ type: "output_text", text: "previous step" }),
        ]) }),
      ]));
      expect(body.input.some((item: { type?: string }) => item.type === "item_reference")).toBe(false);
      if (method === "doStream") expect(body.stream).toBe(true);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it.each(["doGenerate", "doStream"] as const)("sends DeepSeek's compatible %s payload", async (method) => {
    process.env.AI_PROVIDER = "deepseek";
    process.env.DEEPSEEK_API_KEY = "test-deepseek-key";
    const fetchMock = jest.spyOn(globalThis, "fetch").mockRejectedValue(new Error("captured"));
    try {
      const model = getProviderModel();
      if (typeof model === "string") throw new Error("Expected model adapter");
      await expect(model[method]({
        prompt: [{ role: "user", content: [{ type: "text", text: "test" }] }],
        maxOutputTokens: 100,
        tools: [{ type: "function", name: "testTool", inputSchema: { type: "object", properties: {} } }],
      })).rejects.toThrow();
      expect(String(fetchMock.mock.calls[0][0])).toBe("https://api.deepseek.com/chat/completions");
      expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get("authorization")).toBe("Bearer test-deepseek-key");
      const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
      expect(body).toMatchObject({ model: "deepseek-flash", thinking: { type: "disabled" }, max_tokens: 100 });
      expect(body.tools[0].function.name).toBe("testTool");
      if (method === "doStream") expect(body.stream).toBe(true);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it("trims AI_PROVIDER and defaults empty to OpenAI", () => {
    process.env.AI_PROVIDER = "  OpenRouter ";
    expect(getAIProvider()).toBe("openrouter");
    process.env.AI_PROVIDER = "   ";
    expect(getAIProvider()).toBe("openai");
  });

  it.each(["nebi", "open-router", "deep seek"])("rejects unknown AI_PROVIDER %s instead of using OpenAI", (value) => {
    process.env.AI_PROVIDER = value;
    process.env.OPENAI_API_KEY = "sk-test-key";
    expect(() => getAIProvider()).toThrow("Valid providers");
    expect(() => validateAIConfiguration()).toThrow("Unknown AI_PROVIDER");
    expect(() => getProviderModel()).toThrow("Unknown AI_PROVIDER");
    expect(isAIProviderConfigured()).toBe(false);
    expect(() => getActualModelName()).not.toThrow();
    expect(() => getProviderGenerationOptions({ temperature: 0.2 })).not.toThrow();
  });

  it("defaults OpenRouter to the DeepSeek V4.1 Flash model", () => {
    process.env.AI_PROVIDER = "openrouter";
    process.env.OPENROUTER_API_KEY = "sk-or-test";
    expect(getActualModelName()).toBe("deepseek/deepseek-v4.1-flash-1214");
    expect(getProviderModel()).toMatchObject({ modelId: "deepseek/deepseek-v4.1-flash-1214" });
  });

  it("trims AI_MODEL for OpenRouter so reasoning stays off", () => {
    process.env.AI_PROVIDER = "openrouter";
    process.env.OPENROUTER_API_KEY = "sk-or-test";
    process.env.AI_MODEL = " deepseek/deepseek-v4.1-flash-1214 ";
    expect(getProviderModel()).toMatchObject({ modelId: "deepseek/deepseek-v4.1-flash-1214" });
    expect(getActualModelName()).toBe("deepseek/deepseek-v4.1-flash-1214");
  });

  it("requires an OpenRouter key without falling back to OpenAI", () => {
    process.env.AI_PROVIDER = "openrouter";
    process.env.OPENAI_API_KEY = "sk-test-key";
    expect(() => validateAIConfiguration()).toThrow("OPENROUTER_API_KEY");
    expect(() => getProviderModel()).toThrow("OPENROUTER_API_KEY");
    process.env.OPENROUTER_API_KEY = "   ";
    expect(() => getProviderModel()).toThrow("OPENROUTER_API_KEY");
  });

  it.each(["deepseek/deepseek-v4.1-flash-1214:online", "openrouter/auto", "openrouter/other-router", "OpenRouter/auto", "deepseek/deepseek-v4.1-flash-1214:Online"])("rejects OpenRouter model %s that bypasses routing", (model) => {
    process.env.AI_PROVIDER = "openrouter";
    process.env.OPENROUTER_API_KEY = "sk-or-test";
    process.env.AI_MODEL = model;
    expect(() => validateAIConfiguration()).toThrow("zero-retention");
    expect(() => getProviderModel()).toThrow("zero-retention");
  });

  it("sends routing but no reasoning switch for non-DeepSeek OpenRouter models", () => {
    // Other models keep privacy routing but are not limited to the DeepSeek hosts, so e.g. anthropic/* still routes.
    expect(getOpenRouterRequestBody("openai/gpt-6-luna")).toEqual({ provider: { zdr: true, data_collection: "deny" } });
    expect(getOpenRouterRequestBody("anthropic/claude-sonnet-5.5").provider).not.toHaveProperty("only");
    expect(getOpenRouterRequestBody("deepseek/deepseek-v4.1-flash-1214").provider).toMatchObject({ only: ["deepinfra", "fireworks", "together", "baseten"] });
    // Case variants, derived copies and other China-lab models still get the host allowlist.
    // Any vendor not on the open list (other labs, derived copies, unknown names) is limited too, without the DeepSeek reasoning switch.
    for (const id of ["DeepSeek/deepseek-v4.1-flash-1214", "tngtech/deepseek-r1t-chimera", "qwen/qwen3-coder", "moonshotai/kimi-k2", "z-ai/glm-4.6", "minimax/minimax-m2", "baidu/ernie-4.5", "tencent/hunyuan-a13b", "stepfun/step-3", "openai/deepseek-copy"]) {
      expect(getOpenRouterRequestBody(id).provider).toHaveProperty("only");
    }
    expect(getOpenRouterRequestBody("qwen/qwen3-coder")).not.toHaveProperty("reasoning");
    for (const id of ["google/gemini-2.5-flash", "x-ai/grok-4", "mistralai/mistral-large"]) {
      expect(getOpenRouterRequestBody(id)).toEqual({ provider: { zdr: true, data_collection: "deny" } });
    }
    expect(getOpenRouterRequestBody("deepseek/deepseek-v4.1-flash-1214").reasoning).toEqual({ enabled: false });
  });

  it("sends an Anthropic model through OpenRouter with privacy routing only", async () => {
    process.env.AI_PROVIDER = "openrouter";
    process.env.AI_MODEL = "anthropic/claude-sonnet-5.5";
    process.env.OPENROUTER_API_KEY = "sk-or-test";
    expect(() => validateAIConfiguration()).not.toThrow();
    const fetchMock = jest.spyOn(globalThis, "fetch").mockRejectedValue(new Error("captured"));
    try {
      const model = getProviderModel();
      if (typeof model === "string") throw new Error("Expected model adapter");
      await expect(model.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "test" }] }], maxOutputTokens: 10 })).rejects.toThrow();
      const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
      expect(body.model).toBe("anthropic/claude-sonnet-5.5");
      expect(body.provider).toEqual({ zdr: true, data_collection: "deny" });
      expect(body.reasoning).toBeUndefined();
    } finally {
      fetchMock.mockRestore();
    }
  });

  it.each(["doGenerate", "doStream"] as const)("sends OpenRouter %s with zero-retention routing and reasoning off", async (method) => {
    process.env.AI_PROVIDER = "openrouter";
    process.env.AI_MODEL = "deepseek/deepseek-v4.1-flash-1214";
    process.env.OPENROUTER_API_KEY = " sk-or-test ";
    const fetchMock = jest.spyOn(globalThis, "fetch").mockRejectedValue(new Error("captured"));
    try {
      const model = getProviderModel();
      if (typeof model === "string") throw new Error("Expected model adapter");
      await expect(model[method]({
        prompt: [{ role: "user", content: [{ type: "text", text: "test" }] }],
        maxOutputTokens: 100,
        tools: [{ type: "function", name: "testTool", inputSchema: { type: "object", properties: {} } }],
      })).rejects.toThrow();
      expect(String(fetchMock.mock.calls[0][0])).toBe("https://openrouter.ai/api/v1/chat/completions");
      expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get("authorization")).toBe("Bearer sk-or-test");
      const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
      expect(body.model).toBe("deepseek/deepseek-v4.1-flash-1214");
      expect(body.provider).toMatchObject({ zdr: true, data_collection: "deny", allow_fallbacks: true, only: ["deepinfra", "fireworks", "together", "baseten"] });
      expect(body.provider.sort).toBeUndefined();
      expect(body.provider.quantizations).toEqual(["fp8", "mxfp8", "fp6", "int8", "fp16", "bf16", "fp32", "unknown"]);
      expect(body.reasoning).toEqual({ enabled: false });
      expect(body.tools[0].function.name).toBe("testTool");
      if (method === "doStream") expect(body.stream).toBe(true);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it("omits temperature for Azure providers by default", () => {
    process.env.AI_PROVIDER = "azure";

    expect(getProviderGenerationOptions({ temperature: 0.2 })).toEqual({});
  });

  it("allows Azure temperature when explicitly enabled", () => {
    process.env.AI_PROVIDER = "azure";
    process.env.AZURE_INCLUDE_TEMPERATURE = "true";

    expect(getProviderGenerationOptions({ temperature: 0.2 })).toEqual({
      temperature: 0.2,
    });
  });
});
