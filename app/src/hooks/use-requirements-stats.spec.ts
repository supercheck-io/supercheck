describe("requirements stats query options", () => {
  function run(projectId: string | null, query: Record<string, unknown> = {}, projectLoading = false) {
    const useQuery = jest.fn(() => query);
    jest.doMock("@tanstack/react-query", () => ({ useQuery, useIsRestoring: () => false }));
    jest.doMock("./use-project-context", () => ({
      useProjectContext: () => ({ currentProject: projectId ? { id: projectId } : null, loading: projectLoading }),
    }));
    jest.doMock("@/actions/requirements", () => ({ getRequirementsDashboardStats: jest.fn() }));
    const result = require("./use-requirements-stats").useRequirementsStats();
    return { useQuery, result };
  }

  afterEach(() => jest.resetModules());

  it("keys the stats by the active project so another project's counts are never shown", () => {
    jest.isolateModules(() => {
      const { useQuery } = run("project-a");
      expect(useQuery).toHaveBeenCalledWith(
        expect.objectContaining({
          queryKey: ["requirements", "stats", "project-a"],
          enabled: true,
          refetchOnMount: "always",
          meta: { persist: false },
        })
      );
    });
  });

  it("waits for the active project before fetching", () => {
    jest.isolateModules(() => {
      const { useQuery } = run(null);
      expect(useQuery).toHaveBeenCalledWith(expect.objectContaining({ queryKey: ["requirements", "stats", null], enabled: false }));
    });
  });

  it("reports loading, not an empty card, while the active project is still loading", () => {
    jest.isolateModules(() => {
      const { result } = run(null, { isPending: true, isFetching: false }, true);
      expect(result.isLoading).toBe(true);
    });
  });
});
