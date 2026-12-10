import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import Playground from "./index";
import { getSoleK6Location } from "./performance-locations";

const mockSearchParams = new URLSearchParams();
const mockProjectContext = { currentProject: { userRole: "project_editor" } };
const mockSession = { data: { user: { id: "u" } } };
const eu = { code: "eu-central", name: "EU Central", region: "EU", flag: "🇩🇪", supportsK6: true };
const us = { code: "us-east", name: "US East", region: "US", flag: "🇺🇸", supportsK6: false };
const eu2 = { code: "eu-west", name: "EU West", region: "EU", flag: "🇮🇪", supportsK6: true };
let mockLocations: { locations: unknown[]; hasRestrictions: boolean; isLoading: boolean };
const setLocations = (locations: unknown[]) => {
  mockLocations = { locations, hasRestrictions: false, isLoading: false };
};

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn(), warning: jest.fn() } }));
jest.mock("next/navigation", () => ({ useSearchParams: () => mockSearchParams, useRouter: () => ({ push: jest.fn() }) }));
jest.mock("./code-editor", () => ({ CodeEditor: () => null }));
jest.mock("./test-form", () => ({ TestForm: () => null }));
jest.mock("./ai-fix-button", () => ({ AIFixButton: () => null }));
jest.mock("./ai-diff-viewer", () => ({ AIDiffViewer: () => null }));
jest.mock("./guidance-modal", () => ({ GuidanceModal: () => null }));
jest.mock("./ai-create-button", () => ({ AICreateButton: () => null }));
jest.mock("./ai-create-viewer", () => ({ AICreateViewer: () => null }));
jest.mock("./performance-test-report", () => ({ PerformanceTestReport: () => null }));
jest.mock("./template-dialog", () => ({ TemplateDialog: () => null }));
jest.mock("./location-selection-dialog", () => ({
  LocationSelectionDialog: ({ open }: { open: boolean }) => (open ? <div>location dialog</div> : null),
}));
jest.mock("./runtime-info-popover", () => ({ __esModule: true, default: () => null }));
jest.mock("@/components/shared/report-viewer", () => ({ ReportViewer: () => null }));
jest.mock("@/components/recorder", () => ({ RecordButton: () => null }));
jest.mock("@/hooks/use-project-context", () => ({ useProjectContext: () => mockProjectContext }));
jest.mock("@/hooks/use-locations", () => ({ useAvailableLocations: () => mockLocations }));
jest.mock("@/hooks/use-executions", () => ({ notifyExecutionsChanged: jest.fn() }));
jest.mock("@/utils/auth-client", () => ({ useSession: () => mockSession }));
jest.mock("@/actions/requirements", () => ({ getRequirement: jest.fn() }));

const perf = { title: "t", description: null, script: "export default function () {}", priority: "medium" as const, type: "performance" as const };

describe("getSoleK6Location", () => {
  it("returns the location only when exactly one can run k6", () => {
    expect(getSoleK6Location([eu, us])).toBe(eu);
    expect(getSoleK6Location([eu, eu2, us])).toBeUndefined();
    expect(getSoleK6Location([us])).toBeUndefined();
    expect(getSoleK6Location([])).toBeUndefined();
  });
});

describe("Playground k6 run location", () => {
  let fetchMock: jest.Mock;
  beforeEach(() => {
    fetchMock = jest.fn(async (url: string) => ({
      ok: true,
      status: 200,
      json: async () => (url === "/api/validate-script" ? { valid: true } : { error: "stop" }),
    }));
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  const clickRun = async () => {
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^run$/i }));
    });
  };
  const testRunBody = () => {
    const call = fetchMock.mock.calls.find(([u]) => u === "/api/test");
    return call ? JSON.parse(call[1].body) : undefined;
  };

  it("runs directly in the only k6 location, with no dialog", async () => {
    setLocations([eu, us]);
    render(<Playground initialTestData={perf} initialTestId="t1" />);
    expect(screen.getByText("Runs in EU Central")).toBeInTheDocument();
    await clickRun();
    await waitFor(() => expect(testRunBody()).toBeDefined());
    expect(testRunBody().location).toBe("eu-central");
    expect(screen.queryByText("location dialog")).not.toBeInTheDocument();
  });

  it("keeps the dialog when several locations are listed but none can run k6", async () => {
    setLocations([us, { ...us, code: "us-west" }]);
    render(<Playground initialTestData={perf} initialTestId="t1" />);
    await clickRun();
    await waitFor(() => expect(screen.getByText("location dialog")).toBeInTheDocument());
    expect(testRunBody()).toBeUndefined();
  });

  it("opens the dialog when several locations can run k6", async () => {
    setLocations([eu, eu2, us]);
    render(<Playground initialTestData={perf} initialTestId="t1" />);
    expect(screen.queryByText(/Runs in/)).not.toBeInTheDocument();
    await clickRun();
    await waitFor(() => expect(screen.getByText("location dialog")).toBeInTheDocument());
    expect(testRunBody()).toBeUndefined();
  });
});
