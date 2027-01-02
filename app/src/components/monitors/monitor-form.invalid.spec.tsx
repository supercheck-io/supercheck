import React from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { toast } from "sonner";

jest.mock("@/hooks/use-tags", () => ({ useMonitorTags: () => ({}), useSaveMonitorTags: () => ({ mutateAsync: jest.fn() }) }));
jest.mock("./monitor-tags-field", () => ({ MonitorTagsField: () => null }));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock("./location-config-section", () => ({ LocationConfigSection: () => null }));
jest.mock("@/components/shared/test-selector", () => ({ __esModule: true, default: () => null }));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), back: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({ invalidateQueries: jest.fn() }) }));
jest.mock("@/hooks/use-project-context", () => ({ useOpenedProjectId: () => "p1", useProjectContext: () => ({ currentProject: { id: "p1", userRole: "project_editor" } }) }));
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => ({ maxMonitorNotificationChannels: 5 }) }));
jest.mock("@/hooks/use-locations", () => ({ useAvailableLocations: () => ({ locations: [], isLoading: false }) }));
jest.mock("@/hooks/use-tests", () => ({ useTest: () => ({ data: undefined }) }));

import { MonitorForm, formSchema, mcpTargetNeedsHttps } from "./monitor-form";

describe("monitor form invalid submit", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  // The selected test has no FormMessage, so without the toast the button would look dead.
  it("toasts the first schema error for a field with no inline message", async () => {
    render(<MonitorForm hideAlerts monitorType="synthetic_test" />);
    fireEvent.click(screen.getByRole("button", { name: /^Advanced/ }));
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Bot check" } });
    fireEvent.click(screen.getByRole("button", { name: /Next/ }));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Validation Error",
        expect.objectContaining({ description: "Please select a test to monitor" })
      )
    );
  });

  it("does not repeat an error that is already shown under its field", async () => {
    render(<MonitorForm hideAlerts monitorType="http_request" />);
    fireEvent.click(screen.getByRole("button", { name: /Next/ }));

    expect(await screen.findByText(/Target is required/)).toBeInTheDocument();
    expect(toast.error).not.toHaveBeenCalled();
  });

  // A native min={1} check would block submit with only a browser bubble; the schema message must show instead.
  it("shows the inline message for a heartbeat interval of 0", async () => {
    const { container } = render(<MonitorForm hideAlerts monitorType="heartbeat" />);
    expect(container.querySelector("form")).toHaveAttribute("novalidate");
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Nightly backup" } });
    fireEvent.change(screen.getByLabelText("Expect a ping every"), { target: { value: "0" } });
    fireEvent.click(screen.getByRole("button", { name: /Next/ }));
    expect(await screen.findByText("Enter a whole number from 1 minute to 31 days")).toBeInTheDocument();
  });
});

describe("form rules match the server", () => {
  const base = { name: "API", type: "ping_host", target: "example.com", interval: "300" };
  const errorPaths = (input: Record<string, unknown>) => {
    const r = formSchema.safeParse({ ...base, ...input });
    return r.success ? [] : r.error.issues.map((i) => i.path.join("."));
  };

  it("accepts names of 1 to 255 characters and rejects blank or longer ones", () => {
    expect(errorPaths({ name: "x" })).not.toContain("name");
    expect(errorPaths({ name: "x".repeat(255) })).not.toContain("name");
    expect(errorPaths({ name: "x".repeat(256) })).toContain("name");
    expect(errorPaths({ name: "   " })).toContain("name");
  });

  it("rejects a number that is no IPv4 address as a host, and a port that is no whole number", () => {
    for (const target of ["999.1.1.1", "1.2.3", "host.256"]) expect(errorPaths({ target })).toContain("target");
    for (const target of ["10.0.0.1", "db1.example.com", "4.example.com", "::1"]) expect(errorPaths({ target })).toEqual([]);
    const port = (portConfig_port: unknown) => errorPaths({ type: "port_check", portConfig_port });
    for (const bad of ["80.9", "", "70000"]) expect(port(bad)).toContain("portConfig_port");
    expect(port("443")).toEqual([]);
  });

  it("shows an error for the port as typed, instead of saving a cut one", async () => {
    const onSave = jest.fn();
    render(<MonitorForm hideAlerts monitorType="port_check" onSave={onSave} />);
    fireEvent.change(screen.getByLabelText("Target"), { target: { value: "example.com" } });
    fireEvent.change(screen.getByLabelText("Port"), { target: { value: "80.9" } });
    fireEvent.click(screen.getByRole("button", { name: /Next/ }));
    expect(await screen.findByText("Port must be a whole number")).toBeInTheDocument();
    expect(onSave).not.toHaveBeenCalled();
  });

  it("rejects a headers array but accepts an object", () => {
    expect(errorPaths({ type: "http_request", target: "https://a.example", httpConfig_headers: '["a"]' })).toContain("httpConfig_headers");
    expect(errorPaths({ type: "http_request", target: "https://a.example", httpConfig_headers: '{"X-A":"1"}' })).not.toContain("httpConfig_headers");
  });

  it.each(["http_request", "website"])("shows an error for malformed status codes on %s instead of saving other ones", (type) => {
    const codes = (httpConfig_expectedStatusCodes: string) => errorPaths({ type, target: "https://a.example", httpConfig_expectedStatusCodes });
    for (const bad of ["abc", "20x", "299-200", "200,", " "]) expect(codes(bad)).toContain("httpConfig_expectedStatusCodes");
    for (const good of ["200", "200-299, 404", "2xx,4XX"]) expect(codes(good)).not.toContain("httpConfig_expectedStatusCodes");
  });

  it("ignores a status code left behind on a type that does not use it", () => {
    expect(errorPaths({ type: "ping_host", httpConfig_expectedStatusCodes: "abc" })).not.toContain("httpConfig_expectedStatusCodes");
  });

  it("applies the server's header rules: size limits and control characters", () => {
    const headers = (value: object) => errorPaths({ type: "http_request", target: "https://a.example", httpConfig_headers: JSON.stringify(value) });
    expect(headers({ "X-A": "x".repeat(8193) })).toContain("httpConfig_headers");
    expect(headers({ "X-A": "x".repeat(8000), "X-B": "x".repeat(8000), "X-C": "x".repeat(800) })).toContain("httpConfig_headers");
    expect(headers({ "X-A": "a\tb" })).toContain("httpConfig_headers");
    expect(headers({ "X-A": "x".repeat(8192) })).not.toContain("httpConfig_headers");
  });

  it.each(["2001:db8::1", "::1", "fe80::1"])("accepts the IPv6 target %s for ping and port checks", (target) => {
    expect(errorPaths({ target })).not.toContain("target");
    expect(errorPaths({ type: "port_check", target, portConfig_port: 80, portConfig_protocol: "tcp" })).not.toContain("target");
  });

  it("accepts a full host name that ends in a dot, as the server does", () => {
    for (const type of ["ping_host", "port_check"]) {
      const r = formSchema.safeParse({ ...base, type, target: "example.com.", ...(type === "port_check" && { portConfig_port: 443, portConfig_protocol: "tcp" }) });
      expect(r.error?.issues.filter((i) => i.path[0] === "target") ?? []).toEqual([]);
    }
    expect(formSchema.safeParse({ ...base, type: "ping_host", target: "example.com.." }).success).toBe(false);
  });

  it.each(["2001:db8::zz", "1:2:3", "[::1]"])("still rejects the invalid target %s", (target) => {
    expect(errorPaths({ target })).toContain("target");
  });

  it("requires https for an MCP server unless internal targets are allowed", () => {
    expect(mcpTargetNeedsHttps("mcp_server", "http://mcp.example.com/mcp", false)).toBe(true);
    expect(mcpTargetNeedsHttps("mcp_server", "https://mcp.example.com/mcp", false)).toBe(false);
    expect(mcpTargetNeedsHttps("mcp_server", "http://mcp.internal/mcp", true)).toBe(false);
    expect(mcpTargetNeedsHttps("http_request", "http://example.com", false)).toBe(false);
  });
});
