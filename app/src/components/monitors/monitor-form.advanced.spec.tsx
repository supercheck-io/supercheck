import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

jest.mock("@/hooks/use-tags", () => ({ useMonitorTags: () => ({}), useSaveMonitorTags: () => ({ mutateAsync: jest.fn() }) }));
jest.mock("./monitor-tags-field", () => ({ MonitorTagsField: () => null }));
jest.mock("./secret-picker", () => ({ SecretPicker: () => null }));
jest.mock("./location-config-section", () => ({ LocationConfigSection: () => null }));
jest.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({ invalidateQueries: jest.fn() }) }));
jest.mock("@/hooks/use-project-context", () => ({ useOpenedProjectId: () => "p1", useProjectContext: () => ({ currentProject: { id: "p1", userRole: "project_editor" } }) }));
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => ({ maxMonitorNotificationChannels: 5 }) }));
jest.mock("@/hooks/use-locations", () => ({ useAvailableLocations: () => ({ locations: [], isLoading: false }) }));
jest.mock("@/hooks/use-tests", () => ({ useTest: () => ({ data: undefined }) }));
jest.mock("@/components/shared/test-selector", () => ({
  __esModule: true,
  default: ({ onTestsSelected }: { onTestsSelected: (tests: unknown[]) => void }) => (
    <>
      {["Checkout", "Login"].map((name) => <button key={name} type="button" onClick={() => onTestsSelected([{ id: name, name, type: "browser" }])}>{name}</button>)}
    </>
  ),
}));
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn(), back: jest.fn() }), useSearchParams: () => new URLSearchParams() }));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

import { toast } from "sonner";
import { MonitorForm, type FormValues } from "./monitor-form";

const onSave = jest.fn();
const onCreate = jest.fn();
type Props = Partial<React.ComponentProps<typeof MonitorForm>>;
const form = (monitorType: FormValues["type"], props: Props = {}) =>
  render(<MonitorForm hideAlerts monitorType={monitorType} onSave={onSave} onCreate={onCreate} nextStepLabel={null} {...props} />);
const type = (label: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const advanced = () => screen.getByTestId("monitor-advanced-toggle");
const isOpen = () => advanced().getAttribute("aria-expanded") === "true";
const create = () => fireEvent.click(screen.getByRole("button", { name: "Create monitor" }));
const created = async (times = 1) => {
  await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(times));
  return onCreate.mock.calls[times - 1][0];
};

beforeEach(() => jest.clearAllMocks());

describe("what a new monitor asks up front", () => {
  it.each<[FormValues["type"], Props, string[]]>([
    ["website", {}, ["Website address", "Check Interval"]],
    ["http_request", {}, ["Target", "Check Interval"]],
    ["ping_host", {}, ["Target", "Check Interval"]],
    ["port_check", {}, ["Target", "Port", "Check Interval"]],
    ["synthetic_test", {}, ["Check Interval"]],
    ["heartbeat", {}, ["Title", "Schedule", "Expect a ping every", "Grace period"]],
    ["mcp_server", {}, ["Server URL", "Check Interval", "Login"]],
    ["http_request", { aiEndpoint: true }, ["Target", "Check Interval", "API key secret", "No key (endpoint needs none)", "Model"]],
  ])("%s %j", (monitorType, props, labels) => {
    const { container } = form(monitorType, props);
    expect([...container.querySelectorAll("label")].map((label) => label.textContent)).toEqual(labels);
    expect(isOpen()).toBe(false);
    fireEvent.click(advanced());
    // One closed section, with nothing collapsed in it.
    expect(container.querySelectorAll("[aria-expanded][role=button]")).toHaveLength(1);
    expect(screen.getByLabelText("Title")).toBeInTheDocument();
  });
});

describe("a monitor without a title", () => {
  it.each<[FormValues["type"], string | RegExp, string, string]>([
    ["website", "Website address", "https://ops:pw@shop.example.com/a?token=s3cret", "shop.example.com"],
    ["http_request", "Target", "https://api.example.com/health", "api.example.com"],
    ["ping_host", "Target", "db.example.com", "db.example.com"],
    ["port_check", "Target", "10.0.0.1", "10.0.0.1"],
    ["mcp_server", "Server URL", "https://mcp.example.com/mcp", "mcp.example.com"],
  ])("is named after the host of its address: %s", async (monitorType, label, target, name) => {
    form(monitorType);
    type(label, target);
    create();
    const { apiData, formData } = await created();
    expect(apiData).toMatchObject({ name, target });
    // The draft keeps the empty title, so another address gives another name.
    expect(formData.name).toBe("");
  });

  it("follows the address when that is changed later", async () => {
    form("website");
    type("Website address", "https://old.example.com");
    create();
    const { formData } = await created();
    form("website", { initialData: formData });
    fireEvent.change(screen.getAllByLabelText("Website address")[1], { target: { value: "https://new.example.com" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Create monitor" })[1]);
    expect((await created(2)).apiData.name).toBe("new.example.com");
  });

  it("is named after its test, also after another test is chosen", async () => {
    form("synthetic_test");
    fireEvent.click(screen.getByText("Checkout"));
    fireEvent.click(screen.getByText("Login"));
    create();
    expect((await created()).apiData).toMatchObject({ name: "Login", target: "Login" });
  });

  it("shows the name it will get as the placeholder, and keeps a typed one", async () => {
    form("website");
    fireEvent.click(advanced());
    expect(screen.getByLabelText("Title")).toHaveAttribute("placeholder", "My Website");
    type("Website address", "https://shop.example.com/cart");
    expect(screen.getByLabelText("Title")).toHaveAttribute("placeholder", "shop.example.com");
    expect(screen.getByLabelText("Title")).toHaveAccessibleDescription("Left empty, the monitor is named after its address.");
    type("Title", "Shop");
    create();
    expect((await created()).apiData.name).toBe("Shop");
  });
});

describe("errors", () => {
  it("asks for a missing address only, with Advanced closed", async () => {
    form("website");
    create();
    expect(await screen.findByText("Enter the website address")).toBeInTheDocument();
    expect(isOpen()).toBe(false);
    expect(screen.getByLabelText("Website address")).toHaveFocus();
    expect(onCreate).not.toHaveBeenCalled();
  });

  it("asks for a missing test only, with Advanced closed", async () => {
    form("synthetic_test");
    create();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Validation Error", { description: "Please select a test to monitor" }));
    expect(isOpen()).toBe(false);
  });

  it("says that a chosen test is not loaded yet, instead of asking for a title", async () => {
    form("synthetic_test", { initialData: { name: "", type: "synthetic_test", target: "", interval: "1800", syntheticConfig_testId: "t1" } as FormValues });
    create();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Validation Error", { description: expect.stringMatching(/^The test is not loaded yet/) }));
    expect(isOpen()).toBe(false);
    expect(onCreate).not.toHaveBeenCalled();
  });

  it("says at the address when it cannot be a name, and accepts a title then", async () => {
    form("website");
    type("Website address", "https://${x}/");
    create();
    expect(await screen.findByText("This address cannot be used as a name. Add a title under Advanced.")).toBeInTheDocument();
    expect(isOpen()).toBe(false);
    fireEvent.click(advanced());
    type("Title", "Odd host");
    await waitFor(() => expect(screen.queryByText(/cannot be used as a name/)).toBeNull());
    create();
    expect((await created()).apiData.name).toBe("Odd host");
  });

  it.each<[string, string, string]>([
    ["HTTP Headers", "nope", "Headers must be valid JSON"],
    ["Title", "x".repeat(256), "Title must be 255 characters or fewer"],
    ["Title", "Shop ${env}", "Title must not contain HTML tags"],
  ])("opens Advanced again for each failed save on %s, focuses it, and never closes by itself", async (label, value, message) => {
    form("website");
    type("Website address", "https://shop.example.com");
    fireEvent.click(advanced());
    type(new RegExp(`^${label}`), value);
    for (let i = 0; i < 2; i++) {
      fireEvent.click(advanced());
      expect(isOpen()).toBe(false);
      create();
      expect(await screen.findByText(new RegExp(message))).toBeInTheDocument();
      await waitFor(() => expect(screen.getByLabelText(new RegExp(`^${label}`))).toHaveFocus());
    }
    expect(toast.error).not.toHaveBeenCalled();
    type(new RegExp(`^${label}`), "");
    await waitFor(() => expect(screen.queryByText(new RegExp(message))).toBeNull());
    expect(isOpen()).toBe(true);
  });

  it("asks for the title at the top in edit mode", async () => {
    form("website", { editMode: true, id: "m1", onCreate: undefined, nextStepLabel: undefined, initialData: { name: "Shop", type: "website", target: "https://shop.example.com", interval: "300" } as FormValues });
    type("Title", "");
    fireEvent.submit(screen.getByLabelText("Title").closest("form")!);
    expect(await screen.findByText("Enter a title")).toBeInTheDocument();
    expect(isOpen()).toBe(false);
  });
});

describe("what is set", () => {
  const saved = { name: "Shop", type: "website", target: "https://shop.example.com", interval: "300", httpConfig_method: "GET", httpConfig_expectedStatusCodes: "200-299", httpConfig_authType: "none" } as FormValues;
  const edit = (over: Partial<FormValues>) => form("website", { editMode: true, id: "m1", initialData: { ...saved, ...over } });

  it("is one line on the closed section, and a closed section still saves it", async () => {
    form("website");
    type("Website address", "https://shop.example.com");
    fireEvent.click(advanced());
    fireEvent.click(screen.getByRole("switch", { name: "SSL Check" }));
    fireEvent.click(advanced());
    expect(advanced()).toHaveTextContent("Expects any 2xx, SSL check on");
    create();
    expect((await created()).apiData.config).toMatchObject({ enableSslCheck: true });
  });

  it("starts closed for a saved monitor with the defaults, and open when something else is set", () => {
    const plain = edit({});
    expect(isOpen()).toBe(false);
    plain.unmount();
    edit({ httpConfig_keywordInBody: "Welcome" });
    expect(isOpen()).toBe(true);
  });

  it("starts open for a draft with a title, which is not on top there", () => {
    form("website", { initialData: saved });
    expect(isOpen()).toBe(true);
  });

  it("does not claim that a saved monitor has no tags before they are loaded", () => {
    form("ping_host", { editMode: true, id: "m1", initialData: { ...saved, type: "ping_host", target: "db.example.com" } });
    expect(advanced()).not.toHaveTextContent("No tags");
  });
});

describe("the buttons", () => {
  it("creates for the Enter key when there is no next step", async () => {
    const { container } = form("website");
    expect(screen.queryByRole("button", { name: /^Next/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Create monitor" })).toHaveAttribute("type", "submit");
    type("Website address", "https://shop.example.com");
    fireEvent.submit(container.querySelector("form")!);
    await created();
    expect(onSave).not.toHaveBeenCalled();
  });
});
