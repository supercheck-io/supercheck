import React from "react";
import { act, fireEvent, render, waitFor } from "@testing-library/react";

jest.mock("@/hooks/use-tags", () => ({ useMonitorTags: () => ({}), useSaveMonitorTags: () => ({ mutateAsync: jest.fn() }) }));
jest.mock("./monitor-tags-field", () => ({ MonitorTagsField: () => null }));
jest.mock("./secret-picker", () => ({ SecretPicker: () => null }));
jest.mock("./location-config-section", () => ({ LocationConfigSection: () => null }));
jest.mock("@/components/shared/test-selector", () => ({ __esModule: true, default: () => null }));
let mockType = "website";
const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn() };
jest.mock("next/navigation", () => ({ useRouter: () => mockRouter, useSearchParams: () => new URLSearchParams(`type=${mockType}`) }));
jest.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({ invalidateQueries: jest.fn() }) }));
jest.mock("@/hooks/use-project-context", () => ({ useOpenedProjectId: () => "p1", useProjectContext: () => ({ currentProject: { id: "p1", userRole: "project_editor" } }) }));
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => ({ maxMonitorNotificationChannels: 5 }) }));
jest.mock("@/hooks/use-locations", () => ({ useAvailableLocations: () => ({ locations: [], isLoading: false }) }));
jest.mock("@/hooks/use-tests", () => ({ useTest: (id: string | null) => ({ data: id ? { id, title: "Checkout", type: "browser", tags: [] } : undefined }) }));

import { MonitorForm, type FormValues } from "./monitor-form";

const URL_TARGET = "https://api.example.com/health?key=s3cret";
const AUTH = { httpConfig_authType: "basic", httpConfig_authUsername: "ops", httpConfig_authSource: "secret", httpConfig_authSecretKey: "API_PASSWORD" };
const REQUEST = { httpConfig_headers: '{"X-Env":"prod"}', httpConfig_expectedStatusCodes: "200,404", httpConfig_keywordInBody: "ok", httpConfig_keywordShouldBePresent: false, ...AUTH };

type Case = [name: string, type: string, defaults: object, options: object, defaultBody: string, optionsBody: string, editBody: string];
// The bodies are written out, so a moved field cannot change what is sent.
const CASES: Case[] = [
  ["website", "website", { target: URL_TARGET }, { ...REQUEST, websiteConfig_enableSslCheck: true, websiteConfig_sslDaysUntilExpirationWarning: 7 }, 
    String.raw`{"name":"Shop","target":"https://api.example.com/health?key=s3cret","type":"website","frequencyMinutes":5,"config":{"method":"GET","expectedStatusCodes":"200-299","timeoutSeconds":30,"enableSslCheck":false,"locationConfig":{"enabled":false,"locations":[],"threshold":50,"strategy":"majority"}}}`,
    String.raw`{"name":"Shop","target":"https://api.example.com/health?key=s3cret","type":"website","frequencyMinutes":5,"config":{"method":"GET","expectedStatusCodes":"200,404","timeoutSeconds":30,"headers":{"X-Env":"prod"},"auth":{"type":"basic","username":"ops","secretKey":"API_PASSWORD"},"keywordInBody":"ok","keywordInBodyShouldBePresent":false,"enableSslCheck":true,"sslDaysUntilExpirationWarning":7,"locationConfig":{"enabled":false,"locations":[],"threshold":50,"strategy":"majority"}}}`,
    String.raw`{"name":"Renamed","target":"https://api.example.com/health?key=s3cret","type":"website","config":{"retryStrategy":{"maxRetries":1},"expectedStatusCodes":"200,404","headers":{"X-Env":"prod"},"auth":{"type":"basic","username":"ops","secretKey":"API_PASSWORD"},"keywordInBody":"ok","keywordInBodyShouldBePresent":false,"enableSslCheck":true,"sslDaysUntilExpirationWarning":7,"locationConfig":{"enabled":false,"locations":[],"threshold":50,"strategy":"majority"}},"alertConfig":{"enabled":false,"notificationProviders":[],"alertOnFailure":true,"alertOnRecovery":true,"alertOnSslExpiration":true,"failureThreshold":1,"recoveryThreshold":1,"customMessage":"","incidentSeverity":null}}`,
  ],
  ["HTTP", "http_request", { target: URL_TARGET }, { ...REQUEST, httpConfig_method: "POST", httpConfig_body: '{"a":1}' }, 
    String.raw`{"name":"Shop","target":"https://api.example.com/health?key=s3cret","type":"http_request","frequencyMinutes":5,"config":{"method":"GET","expectedStatusCodes":"200-299","timeoutSeconds":30,"locationConfig":{"enabled":false,"locations":[],"threshold":50,"strategy":"majority"}}}`,
    String.raw`{"name":"Shop","target":"https://api.example.com/health?key=s3cret","type":"http_request","frequencyMinutes":5,"config":{"method":"POST","expectedStatusCodes":"200,404","timeoutSeconds":30,"headers":{"X-Env":"prod"},"body":"{\"a\":1}","auth":{"type":"basic","username":"ops","secretKey":"API_PASSWORD"},"keywordInBody":"ok","keywordInBodyShouldBePresent":false,"locationConfig":{"enabled":false,"locations":[],"threshold":50,"strategy":"majority"}}}`,
    String.raw`{"name":"Renamed","target":"https://api.example.com/health?key=s3cret","type":"http_request","config":{"retryStrategy":{"maxRetries":1},"method":"POST","expectedStatusCodes":"200,404","headers":{"X-Env":"prod"},"body":"{\"a\":1}","auth":{"type":"basic","username":"ops","secretKey":"API_PASSWORD"},"keywordInBody":"ok","keywordInBodyShouldBePresent":false,"locationConfig":{"enabled":false,"locations":[],"threshold":50,"strategy":"majority"}},"alertConfig":{"enabled":false,"notificationProviders":[],"alertOnFailure":true,"alertOnRecovery":true,"alertOnSslExpiration":false,"failureThreshold":1,"recoveryThreshold":1,"customMessage":"","incidentSeverity":null}}`,
  ],
  ["ping", "ping_host", { target: "db.example.com" }, { interval: "60" }, 
    String.raw`{"name":"Shop","target":"db.example.com","type":"ping_host","frequencyMinutes":5,"config":{"timeoutSeconds":5,"locationConfig":{"enabled":false,"locations":[],"threshold":50,"strategy":"majority"}}}`,
    String.raw`{"name":"Shop","target":"db.example.com","type":"ping_host","frequencyMinutes":1,"config":{"timeoutSeconds":5,"locationConfig":{"enabled":false,"locations":[],"threshold":50,"strategy":"majority"}}}`,
    String.raw`{"name":"Renamed","target":"db.example.com","type":"ping_host","config":{"retryStrategy":{"maxRetries":1},"locationConfig":{"enabled":false,"locations":[],"threshold":50,"strategy":"majority"}},"alertConfig":{"enabled":false,"notificationProviders":[],"alertOnFailure":true,"alertOnRecovery":true,"alertOnSslExpiration":false,"failureThreshold":1,"recoveryThreshold":1,"customMessage":"","incidentSeverity":null}}`,
  ],
  ["port", "port_check", { target: "db.example.com", portConfig_port: 5432 }, { portConfig_protocol: "udp", portConfig_expectClosed: true }, 
    String.raw`{"name":"Shop","target":"db.example.com","type":"port_check","frequencyMinutes":5,"config":{"port":5432,"protocol":"tcp","expectClosed":false,"timeoutSeconds":10,"locationConfig":{"enabled":false,"locations":[],"threshold":50,"strategy":"majority"}}}`,
    String.raw`{"name":"Shop","target":"db.example.com","type":"port_check","frequencyMinutes":5,"config":{"port":5432,"protocol":"udp","expectClosed":true,"timeoutSeconds":10,"locationConfig":{"enabled":false,"locations":[],"threshold":50,"strategy":"majority"}}}`,
    String.raw`{"name":"Renamed","target":"db.example.com","type":"port_check","config":{"retryStrategy":{"maxRetries":1},"port":5432,"protocol":"udp","expectClosed":true,"locationConfig":{"enabled":false,"locations":[],"threshold":50,"strategy":"majority"}},"alertConfig":{"enabled":false,"notificationProviders":[],"alertOnFailure":true,"alertOnRecovery":true,"alertOnSslExpiration":false,"failureThreshold":1,"recoveryThreshold":1,"customMessage":"","incidentSeverity":null}}`,
  ],
  ["synthetic", "synthetic_test", { syntheticConfig_testId: "t1" }, { interval: "3600" }, 
    String.raw`{"name":"Shop","target":"t1","type":"synthetic_test","frequencyMinutes":30,"config":{"testId":"t1","testTitle":"Checkout","playwrightOptions":{"headless":true,"timeout":300000,"retries":0},"locationConfig":{"enabled":false,"locations":[],"threshold":50,"strategy":"majority"}}}`,
    String.raw`{"name":"Shop","target":"t1","type":"synthetic_test","frequencyMinutes":60,"config":{"testId":"t1","testTitle":"Checkout","playwrightOptions":{"headless":true,"timeout":300000,"retries":0},"locationConfig":{"enabled":false,"locations":[],"threshold":50,"strategy":"majority"}}}`,
    String.raw`{"name":"Renamed","target":"t1","type":"synthetic_test","config":{"retryStrategy":{"maxRetries":1},"testId":"t1","testTitle":"Checkout","locationConfig":{"enabled":false,"locations":[],"threshold":50,"strategy":"majority"}},"alertConfig":{"enabled":false,"notificationProviders":[],"alertOnFailure":true,"alertOnRecovery":true,"alertOnSslExpiration":false,"failureThreshold":1,"recoveryThreshold":1,"customMessage":"","incidentSeverity":null}}`,
  ],
  ["heartbeat", "heartbeat", {}, { heartbeatConfig_mode: "cron", heartbeatConfig_cron: "0 2 * * *", heartbeatConfig_timezone: "Europe/Berlin", heartbeatConfig_grace: "30" }, 
    String.raw`{"name":"Shop","target":"","type":"heartbeat","frequencyMinutes":60,"config":{"heartbeat":{"graceMinutes":12}}}`,
    String.raw`{"name":"Shop","target":"","type":"heartbeat","frequencyMinutes":60,"config":{"heartbeat":{"graceMinutes":30,"cron":"0 2 * * *","timezone":"Europe/Berlin"}}}`,
    String.raw`{"name":"Renamed","target":"","type":"heartbeat","config":{"retryStrategy":{"maxRetries":1},"heartbeat":{"graceMinutes":30,"cron":"0 2 * * *","timezone":"Europe/Berlin"}},"alertConfig":{"enabled":false,"notificationProviders":[],"alertOnFailure":true,"alertOnRecovery":true,"alertOnSslExpiration":false,"failureThreshold":1,"recoveryThreshold":1,"customMessage":"","incidentSeverity":null}}`,
  ],
  ["MCP", "mcp_server", { target: "https://mcp.example.com/mcp" }, { mcpConfig_authType: "header", mcpConfig_secretKey: "MCP_KEY", mcpConfig_headerName: "X-Api-Key", mcpConfig_protocol: "2026", mcpConfig_requiredTools: ["search"], mcpConfig_toolName: "search", mcpConfig_toolArgs: '{"q":"a"}', mcpConfig_toolExpect: "found", mcpConfig_slowMs: "2000", mcpConfig_timeoutSeconds: "20" }, 
    String.raw`{"name":"Shop","target":"https://mcp.example.com/mcp","type":"mcp_server","frequencyMinutes":5,"config":{"mcp":{"auth":{"type":"none"}},"timeoutSeconds":30,"locationConfig":{"enabled":false,"locations":[],"threshold":50,"strategy":"majority"}}}`,
    String.raw`{"name":"Shop","target":"https://mcp.example.com/mcp","type":"mcp_server","frequencyMinutes":5,"config":{"mcp":{"auth":{"type":"header","secretKey":"MCP_KEY","headerName":"X-Api-Key"},"protocol":"2026","requiredTools":["search"],"toolCall":{"name":"search","arguments":{"q":"a"},"expectText":"found"},"slowMs":2000},"timeoutSeconds":20,"locationConfig":{"enabled":false,"locations":[],"threshold":50,"strategy":"majority"}}}`,
    String.raw`{"name":"Renamed","target":"https://mcp.example.com/mcp","type":"mcp_server","config":{"retryStrategy":{"maxRetries":1},"mcp":{"auth":{"type":"header","secretKey":"MCP_KEY","headerName":"X-Api-Key"},"protocol":"2026","requiredTools":["search"],"toolCall":{"name":"search","arguments":{"q":"a"},"expectText":"found"},"slowMs":2000},"timeoutSeconds":20,"locationConfig":{"enabled":false,"locations":[],"threshold":50,"strategy":"majority"}},"alertConfig":{"enabled":false,"notificationProviders":[],"alertOnFailure":true,"alertOnRecovery":true,"alertOnSslExpiration":false,"failureThreshold":1,"recoveryThreshold":1,"customMessage":"","incidentSeverity":null}}`,
  ],
  ["AI endpoint", "ai_endpoint", { target: "https://api.openai.com/v1/chat/completions", aiConfig_model: "gpt-4o-mini", aiConfig_secretKey: "OPENAI_KEY" }, { aiConfig_keyHeader: "api-key", aiConfig_prompt: "Say OK", aiConfig_maxTokens: "32", aiConfig_expectText: "OK", aiConfig_firstTokenTimeoutSeconds: "2.5", aiConfig_timeoutSeconds: "30", aiConfig_warnFirstTokenMs: "900", aiConfig_warnTotalTokens: "400" }, 
    String.raw`{"name":"Shop","target":"https://api.openai.com/v1/chat/completions","type":"http_request","frequencyMinutes":5,"config":{"aiEndpoint":{"model":"gpt-4o-mini","secretKey":"OPENAI_KEY"},"timeoutSeconds":60,"locationConfig":{"enabled":false,"locations":[],"threshold":50,"strategy":"majority"}}}`,
    String.raw`{"name":"Shop","target":"https://api.openai.com/v1/chat/completions","type":"http_request","frequencyMinutes":5,"config":{"aiEndpoint":{"model":"gpt-4o-mini","secretKey":"OPENAI_KEY","keyHeader":"api-key","prompt":"Say OK","maxTokens":32,"expectText":"OK","firstTokenTimeoutMs":2500,"warnFirstTokenMs":900,"warnTotalTokens":400},"timeoutSeconds":30,"locationConfig":{"enabled":false,"locations":[],"threshold":50,"strategy":"majority"}}}`,
    String.raw`{"name":"Renamed","target":"https://api.openai.com/v1/chat/completions","type":"http_request","config":{"retryStrategy":{"maxRetries":1},"aiEndpoint":{"model":"gpt-4o-mini","secretKey":"OPENAI_KEY","keyHeader":"api-key","prompt":"Say OK","maxTokens":32,"expectText":"OK","firstTokenTimeoutMs":2500,"warnFirstTokenMs":900,"warnTotalTokens":400},"timeoutSeconds":30,"locationConfig":{"enabled":false,"locations":[],"threshold":50,"strategy":"majority"}},"alertConfig":{"enabled":false,"notificationProviders":[],"alertOnFailure":true,"alertOnRecovery":true,"alertOnSslExpiration":false,"failureThreshold":1,"recoveryThreshold":1,"customMessage":"","incidentSeverity":null}}`,
  ],
];

const DEFAULTS = {
  name: "Shop", target: "", httpConfig_authType: "none", httpConfig_method: "GET", httpConfig_headers: "", httpConfig_body: "",
  httpConfig_expectedStatusCodes: "200-299", httpConfig_keywordInBody: "", httpConfig_keywordShouldBePresent: true, portConfig_port: 80,
  portConfig_protocol: "tcp", portConfig_expectClosed: false, websiteConfig_enableSslCheck: false, websiteConfig_sslDaysUntilExpirationWarning: 30,
  syntheticConfig_testId: "", mcpConfig_authType: "none", mcpConfig_protocol: "auto", mcpConfig_timeoutSeconds: "30",
  heartbeatConfig_every: "1", heartbeatConfig_everyUnit: "hours", heartbeatConfig_grace: "12", heartbeatConfig_graceUnit: "minutes", heartbeatConfig_mode: "interval", heartbeatConfig_cron: "", heartbeatConfig_timezone: "UTC",
};

async function sent(type: string, answers: object, edit: boolean) {
  mockType = type;
  const stored = type === "ai_endpoint" ? "http_request" : type;
  const initialData = {
    ...DEFAULTS, type: stored, interval: type === "synthetic_test" ? "1800" : "300",
    ...(type === "ai_endpoint" && { preset: "ai_endpoint", aiConfig_timeoutSeconds: "60" }),
    ...answers,
  } as unknown as FormValues;
  const onSave = jest.fn();
  const { container } = render(
    <MonitorForm hideAlerts={!edit} editMode={edit} id={edit ? "m1" : undefined} monitorType={stored as FormValues["type"]} initialData={initialData} initialConfig={edit ? { retryStrategy: { maxRetries: 1 } } : undefined} onSave={edit ? undefined : onSave} />,
  );
  await act(async () => {});
  if (edit) {
    fireEvent.change(container.querySelector("input[name=name]")!, { target: { value: "Renamed" } });
    fireEvent.submit(container.querySelector("form")!);
    await waitFor(() => expect(global.fetch).toHaveBeenCalled());
    const [url, init] = (global.fetch as jest.Mock).mock.calls[0];
    expect([url, init.method]).toEqual(["/api/monitors/m1", "PUT"]);
    return init.body as string;
  }
  fireEvent.submit(container.querySelector("form")!);
  await waitFor(() => expect(onSave).toHaveBeenCalled());
  return JSON.stringify(onSave.mock.calls[0][0].apiData);
}

beforeEach(() => { global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ id: "m1" }) }) as never; });

describe.each(CASES)("the saved body of a %s monitor", (_name, type, defaults, options, defaultBody, optionsBody, editBody) => {
  it("is the same with the defaults", async () => expect(await sent(type, defaults, false)).toBe(defaultBody));
  it("is the same with every option set", async () => expect(await sent(type, { ...defaults, ...options }, false)).toBe(optionsBody));
  it("is the same after an edit", async () => expect(await sent(type, { ...defaults, ...options }, true)).toBe(editBody));
});

// The form keeps the typed body while the method changes, so this is the state after a switch from POST.
it.each([["GET", false], ["HEAD", false], ["OPTIONS", false], ["DELETE", true], ["PATCH", true]])("shows and sends a body with %s: %s", async (method, sends) => {
  const body = JSON.parse(await sent("http_request", { target: URL_TARGET, httpConfig_method: method, httpConfig_body: "x=1", httpConfig_headers: '{"X-Env":"prod"}' }, false));
  expect(document.querySelector("textarea[name=httpConfig_headers]")).not.toBeNull();
  expect(document.querySelector("textarea[name=httpConfig_body]") !== null).toBe(sends);
  expect(body.config.body).toBe(sends ? "x=1" : undefined);
});

// The API keeps a stored address it would refuse today, so renaming such a monitor must work here too.
it("saves a rename while the stored address is one today's rules refuse", async () => {
  const body = JSON.parse(await sent("ping_host", { name: "Old", target: "999.1.1.1" }, true));
  expect(body).toMatchObject({ name: "Renamed", target: "999.1.1.1" });
});

it("saves the port the check accepted while the stored address is one today's rules refuse", async () => {
  const body = JSON.parse(await sent("port_check", { name: "Old", target: "999.1.1.1", portConfig_port: "1e3" as never, portConfig_protocol: "tcp" }, true));
  expect(body.config.port).toBe(1000);
});
