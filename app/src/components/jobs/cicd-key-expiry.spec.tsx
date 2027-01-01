import { render, screen } from "@testing-library/react";
import { CicdSettings } from "./cicd-settings";

const mockProject = { currentProject: { id: "p1", userRole: "project_admin" } };
jest.mock("@/hooks/use-project-context", () => ({ useProjectContext: () => mockProject, useOpenedProjectId: () => "p1" }));
jest.mock("./api-key-dialog", () => ({ ApiKeyDialog: () => null }));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

const HOUR = 3_600_000;
const show = async (expiresAt: Date) => {
  const key = { id: "k1", name: "GitHub Actions", enabled: true, expiresAt: expiresAt.toISOString(), createdAt: new Date(Date.now() - 90 * 24 * HOUR).toISOString(), lastRequest: null, start: "job_", createdByName: "Maya" };
  global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ apiKeys: [key] }) })) as unknown as typeof fetch;
  render(<CicdSettings jobId="j1" />);
  await screen.findByText("GitHub Actions");
};

it("control: a key that ended two days ago reads Expired", async () => {
  await show(new Date(Date.now() - 48 * HOUR));
  expect(screen.getByText("Expired")).toBeInTheDocument();
});

it("a key that ended an hour ago, which the server refuses, reads Expired", async () => {
  await show(new Date(Date.now() - HOUR));
  expect(screen.getByText("Expired")).toBeInTheDocument();
});
