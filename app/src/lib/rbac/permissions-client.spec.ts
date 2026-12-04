import { Role, canProposeSreCopilotActions, canUseSreCopilot, canUseSreLiveConnectors } from "./permissions-client";

describe("AI SRE client permission helpers", () => {
  it("opens Copilot chat to every project role, viewers included", () => {
    expect(canUseSreCopilot(Role.PROJECT_ADMIN)).toBe(true);
    expect(canUseSreCopilot(Role.PROJECT_EDITOR)).toBe(true);
    expect(canUseSreCopilot(Role.PROJECT_VIEWER)).toBe(true);
    expect(canUseSreCopilot(undefined)).toBe(false);
  });

  it("offers Copilot changes only to roles that may make them", () => {
    expect(canProposeSreCopilotActions(Role.PROJECT_EDITOR)).toBe(true);
    expect(canProposeSreCopilotActions(Role.ORG_OWNER)).toBe(true);
    expect(canProposeSreCopilotActions(Role.PROJECT_VIEWER)).toBe(false);
    expect(canProposeSreCopilotActions(undefined)).toBe(false);
  });

  it("allows live connector tools only for roles with connector investigate permission", () => {
    expect(canUseSreLiveConnectors(Role.PROJECT_ADMIN)).toBe(true);
    expect(canUseSreLiveConnectors(Role.ORG_OWNER)).toBe(true);
    expect(canUseSreLiveConnectors(Role.PROJECT_EDITOR)).toBe(false);
    expect(canUseSreLiveConnectors(Role.PROJECT_VIEWER)).toBe(false);
  });
});
