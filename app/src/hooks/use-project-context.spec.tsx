import { act, renderHook, waitFor } from "@testing-library/react";
import React from "react";
import { useProjectContextState, clearProjectsCache, ProjectContextProvider, useOpenedProjectId, useProjectContext } from "./use-project-context";
import { announceProjectChange, reloadProjectContext } from "@/lib/project-navigation";

jest.mock("@/lib/project-navigation", () => ({
  announceProjectChange: jest.fn(), reloadProjectContext: jest.fn(),
  listenForProjectChanges: jest.fn(() => jest.fn()),
}));
jest.mock("sonner", () => ({ toast: { error: jest.fn() } }));

const project = { id: "project-1", name: "Home", organizationId: "home", isDefault: true, userRole: "org_owner" };

describe("project switching", () => {
  const originalFetch = global.fetch;
  beforeEach(() => { jest.clearAllMocks(); clearProjectsCache(); });
  afterEach(() => { jest.restoreAllMocks(); global.fetch = originalFetch; });

  it.each([false, true])("clears caches and notifies other tabs after selecting an invited project (storage disabled: %s)", async disabled => {
    const invited = { ...project, id: "invited", organizationId: "team", userRole: "project_editor" };
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ success: true, project: invited }) });
    if (disabled) jest.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("disabled"); });
    const { result } = renderHook(() => useProjectContextState({ initialProjects: [project, invited], initialCurrentProject: project }));
    let success;
    await act(async () => { success = await result.current.switchProject("invited"); });
    expect(success).toBe(true);
    expect(result.current.currentProject?.organizationId).toBe("team");
    expect(announceProjectChange).toHaveBeenCalledTimes(1);
    expect(reloadProjectContext).toHaveBeenCalledWith(clearProjectsCache, undefined);
  });

  it("reloads into the requested destination after a switch", async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ success: true, project }) });
    const { result } = renderHook(() => useProjectContextState({ initialProjects: [project], initialCurrentProject: project }));
    await act(async () => { await result.current.switchProject("project-1", "/setup?project=project-1"); });
    expect(reloadProjectContext).toHaveBeenCalledWith(clearProjectsCache, "/setup?project=project-1");
  });

  it("preserves context and cache after a rejected switch", async () => {
    jest.spyOn(console, "error").mockImplementation(() => {});
    global.fetch = jest.fn().mockResolvedValue({ ok: false, json: async () => ({ error: "Access denied" }) });
    const { result } = renderHook(() => useProjectContextState({ initialProjects: [project], initialCurrentProject: project }));
    await act(async () => { expect(await result.current.switchProject("foreign")).toBe(false); });
    expect(result.current.currentProject).toEqual(project);
    expect(reloadProjectContext).not.toHaveBeenCalled();
    expect(announceProjectChange).not.toHaveBeenCalled();
  });
});

describe("refreshing projects", () => {
  const originalFetch = global.fetch;
  afterEach(() => { jest.restoreAllMocks(); global.fetch = originalFetch; clearProjectsCache(); });

  it("keeps the current list and reports the error when a refresh fails", async () => {
    jest.spyOn(console, "error").mockImplementation(() => {});
    global.fetch = jest.fn().mockRejectedValue(new Error("offline"));
    const { result } = renderHook(() => useProjectContextState({ initialProjects: [project], initialCurrentProject: project }));
    await act(async () => { await result.current.refreshProjects(); });
    expect(result.current.error).toBe("offline");
    expect(result.current.projects).toEqual([project]);
    expect(result.current.currentProject).toEqual(project);
  });
});

describe("useOpenedProjectId", () => {
  const originalFetch = global.fetch;
  afterEach(() => { global.fetch = originalFetch; clearProjectsCache(); });

  it("keeps the project the view opened in after the current project changes", async () => {
    const invited = { ...project, id: "invited", organizationId: "team" };
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ success: true, project: invited }) });
    const wrapper = ({ children }: { children: React.ReactNode }) =>
      <ProjectContextProvider initialProjects={[project, invited]} initialCurrentProject={project}>{children}</ProjectContextProvider>;
    const { result } = renderHook(() => ({ opened: useOpenedProjectId(), context: useProjectContext() }), { wrapper });
    await act(async () => { await result.current.context.switchProject("invited"); });
    expect(result.current.context.currentProject?.id).toBe("invited");
    expect(result.current.opened).toBe("project-1");
  });

  it("is undefined outside a project context, so no expected project is sent", () => {
    expect(renderHook(() => useOpenedProjectId()).result.current).toBeUndefined();
  });
});

describe("empty project seed", () => {
  const originalFetch = global.fetch;
  beforeEach(() => { jest.clearAllMocks(); clearProjectsCache(); });
  afterEach(() => { global.fetch = originalFetch; });

  it("fetches projects when the layout seed is empty (rendered before setup-defaults finished)", async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ success: true, data: [project], currentProject: project }) });
    const { result } = renderHook(() => useProjectContextState({ initialProjects: [], initialCurrentProject: null }));
    expect(result.current.loading).toBe(true);
    await waitFor(() => expect(result.current.currentProject).toEqual(project));
    expect(result.current.projects).toEqual([project]);
    expect(global.fetch).toHaveBeenCalledWith("/api/projects");
  });

  it("fetches once and ignores a cached list when the seed is empty", async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ success: true, data: [] }) });
    const first = renderHook(() => useProjectContextState({ initialProjects: [project], initialCurrentProject: project }));
    first.unmount();
    const { result } = renderHook(() => useProjectContextState({ initialProjects: [], initialCurrentProject: null }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.projects).toEqual([]);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("does not trust a cached empty list", async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ success: true, data: [] }) });
    const first = renderHook(() => useProjectContextState());
    await waitFor(() => expect(first.result.current.loading).toBe(false));
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ success: true, data: [project], currentProject: project }) });
    const { result } = renderHook(() => useProjectContextState());
    await waitFor(() => expect(result.current.projects).toEqual([project]));
  });

  it("keeps a non-empty seed without fetching", () => {
    global.fetch = jest.fn();
    renderHook(() => useProjectContextState({ initialProjects: [project], initialCurrentProject: project }));
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
