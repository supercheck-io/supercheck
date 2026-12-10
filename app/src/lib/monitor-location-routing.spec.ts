/** @jest-environment node */

jest.mock("@/lib/location-registry", () => ({
  getAllEnabledLocationCodes: jest.fn(),
  getWorkloadCapableLocationCodes: jest.fn(),
  getDefaultLocationCodes: jest.fn(),
  getFirstDefaultLocationCode: jest.fn(),
  getProjectAvailableLocationCodes: jest.fn(),
  hasProjectLocationRestrictions: jest.fn(),
  PROJECT_RESTRICTED_LOCATIONS_DISABLED_ERROR:
    "All restricted locations for this project are currently disabled. Enable at least one assigned location or remove the project restrictions.",
}));

jest.mock("@/lib/worker-registry", () => ({
  getActiveWorkerQueueNames: jest.fn(),
}));

import {
  findLocationsOutsideProject,
  findUnsupportedMonitorLocations,
  isMonitorLocationResolutionError,
  partitionMonitorLocationsByAvailability,
  resolveDefaultMonitorLocations,
  resolveMonitorLocations,
  unsupportedMonitorLocationsMessage,
} from "./monitor-location-routing";

const locationRegistry = jest.requireMock("@/lib/location-registry") as {
  getAllEnabledLocationCodes: jest.Mock;
  getWorkloadCapableLocationCodes: jest.Mock;
  getDefaultLocationCodes: jest.Mock;
  getFirstDefaultLocationCode: jest.Mock;
  getProjectAvailableLocationCodes: jest.Mock;
  hasProjectLocationRestrictions: jest.Mock;
};

const workerRegistry = jest.requireMock("@/lib/worker-registry") as {
  getActiveWorkerQueueNames: jest.Mock;
};

describe("monitor-location-routing", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    locationRegistry.getAllEnabledLocationCodes.mockResolvedValue(["us-east", "eu-central"]);
    locationRegistry.getWorkloadCapableLocationCodes.mockResolvedValue(["us-east", "eu-central"]);
    locationRegistry.getDefaultLocationCodes.mockResolvedValue(["us-east"]);
    locationRegistry.getFirstDefaultLocationCode.mockResolvedValue("us-east");
    locationRegistry.getProjectAvailableLocationCodes.mockResolvedValue(["us-east", "eu-central"]);
    locationRegistry.hasProjectLocationRestrictions.mockResolvedValue(false);
    workerRegistry.getActiveWorkerQueueNames.mockResolvedValue(
      new Set(["monitor-us-east"])
    );
  });

  it("filters explicit monitor locations against enabled and project-allowed sets", async () => {
    locationRegistry.getProjectAvailableLocationCodes.mockResolvedValue(["eu-central"]);

    const result = await resolveMonitorLocations(
      {
        enabled: true,
        locations: ["us-east", "eu-central", "eu-central"],
        threshold: 50,
        strategy: "majority",
      },
      "project-1"
    );

    expect(result).toEqual(["eu-central"]);
  });

  it.each([["a string", "eu-central"], ["an object", { a: 1 }], ["null", null]])(
    "treats stored locations that are %s as the defaults instead of throwing",
    async (_label, locations) => {
      const result = await resolveMonitorLocations(
        { enabled: true, locations, threshold: 50, strategy: "majority" } as never,
        "project-1"
      );
      expect(result).toEqual(["us-east"]);
      await expect(
        findLocationsOutsideProject({ enabled: true, locations } as never, "project-1")
      ).resolves.toEqual([]);
    }
  );

  it("throws when explicit monitor locations are no longer valid", async () => {
    locationRegistry.getProjectAvailableLocationCodes.mockResolvedValue([]);

    await expect(
      resolveMonitorLocations(
        {
          enabled: true,
          locations: ["us-east"],
          threshold: 50,
          strategy: "majority",
        },
        "project-1"
      )
    ).rejects.toThrow(
      "Monitor has locations explicitly configured [us-east] but none are currently enabled for this project."
    );
  });

  it("falls back to project-allowed defaults when restricted", async () => {
    locationRegistry.getDefaultLocationCodes.mockResolvedValue(["us-east"]);
    locationRegistry.hasProjectLocationRestrictions.mockResolvedValue(true);
    locationRegistry.getProjectAvailableLocationCodes.mockResolvedValue(["eu-central"]);

    const result = await resolveDefaultMonitorLocations("project-1");

    expect(result).toEqual(["eu-central"]);
  });

  it("throws when restricted projects have no enabled allowed locations", async () => {
    locationRegistry.getDefaultLocationCodes.mockResolvedValue(["us-east"]);
    locationRegistry.hasProjectLocationRestrictions.mockResolvedValue(true);
    locationRegistry.getProjectAvailableLocationCodes.mockResolvedValue([]);

    await expect(resolveDefaultMonitorLocations("project-1")).rejects.toThrow(
      "All restricted locations for this project are currently disabled."
    );
  });

  it("classifies disabled restriction errors as location-resolution failures", () => {
    expect(
      isMonitorLocationResolutionError(
        "All restricted locations for this project are currently disabled. Enable at least one assigned location or remove the project restrictions."
      )
    ).toBe(true);
  });

  it("classifies explicit invalid monitor location errors as location-resolution failures", () => {
    expect(
      isMonitorLocationResolutionError(
        "Monitor has locations explicitly configured [us-east] but none are currently enabled for this project. Re-enable the locations or update the monitor's location configuration."
      )
    ).toBe(true);
  });

  it("only keeps locations with both queue objects and live worker heartbeats", async () => {
    const result = await partitionMonitorLocationsByAvailability(
      ["us-east", "eu-central", "ap-south"],
      ["us-east", "eu-central"],
      (location) => `monitor-${location}`
    );

    expect(result).toEqual({
      enqueuedLocations: ["us-east"],
      skippedLocations: ["eu-central", "ap-south"],
    });
  });
});

describe("monitor-location-routing workload capabilities", () => {
  const synthetic = { monitorType: "synthetic_test" };
  const config = (locations: string[]) => ({
    enabled: true,
    locations,
    threshold: 50,
    strategy: "majority" as const,
  });

  beforeEach(() => {
    jest.clearAllMocks();
    locationRegistry.getAllEnabledLocationCodes.mockResolvedValue(["eu-central", "us-east", "asia-pacific"]);
    locationRegistry.getWorkloadCapableLocationCodes.mockResolvedValue(["eu-central"]);
    locationRegistry.getDefaultLocationCodes.mockResolvedValue(["eu-central"]);
    locationRegistry.getFirstDefaultLocationCode.mockResolvedValue("eu-central");
    locationRegistry.getProjectAvailableLocationCodes.mockResolvedValue(["eu-central", "us-east", "asia-pacific"]);
    locationRegistry.hasProjectLocationRestrictions.mockResolvedValue(false);
  });

  it("drops locations without the uptime capability from an explicit selection", async () => {
    await expect(
      resolveMonitorLocations(config(["eu-central", "us-east", "asia-pacific"]), "p1", { monitorType: "website" })
    ).resolves.toEqual(["eu-central"]);
  });

  it("falls back to the capable default when no selected uptime location is capable", async () => {
    locationRegistry.getDefaultLocationCodes.mockResolvedValue(["us-east", "eu-central"]);
    locationRegistry.getWorkloadCapableLocationCodes.mockResolvedValue(["asia-pacific", "us-east"]);
    await expect(
      resolveMonitorLocations(config(["eu-central"]), "p1", { monitorType: "website" })
    ).resolves.toEqual(["us-east"]);
  });

  it("keeps the capable defaults for an uptime monitor with no selection, and one capable location when there is no capable default", async () => {
    locationRegistry.getDefaultLocationCodes.mockResolvedValue(["eu-central", "us-east"]);
    locationRegistry.getWorkloadCapableLocationCodes.mockResolvedValue(["asia-pacific", "us-east"]);
    await expect(resolveDefaultMonitorLocations("p1", { monitorType: "website" })).resolves.toEqual(["us-east"]);
    locationRegistry.getDefaultLocationCodes.mockResolvedValue(["eu-central"]);
    await expect(resolveDefaultMonitorLocations("p1", { monitorType: "ping_host" })).resolves.toEqual(["asia-pacific"]);
    locationRegistry.getDefaultLocationCodes.mockResolvedValue([]);
    await expect(resolveDefaultMonitorLocations(undefined, { monitorType: "port_check" })).resolves.toEqual(["asia-pacific"]);
  });

  it("picks the first capable location the project may use when there is no default", async () => {
    locationRegistry.getDefaultLocationCodes.mockResolvedValue([]);
    locationRegistry.getWorkloadCapableLocationCodes.mockResolvedValue(["eu-central", "us-east", "asia-pacific"]);
    locationRegistry.hasProjectLocationRestrictions.mockResolvedValue(true);
    locationRegistry.getProjectAvailableLocationCodes.mockResolvedValue(["us-east", "asia-pacific"]);
    await expect(resolveDefaultMonitorLocations("p1", { monitorType: "website" })).resolves.toEqual(["us-east"]);
  });

  it("keeps resolving to the self-hosted local location when no location row is enabled", async () => {
    locationRegistry.getDefaultLocationCodes.mockResolvedValue([]);
    locationRegistry.getWorkloadCapableLocationCodes.mockResolvedValue([]);
    locationRegistry.getAllEnabledLocationCodes.mockResolvedValue([]);
    locationRegistry.getFirstDefaultLocationCode.mockResolvedValue("local");
    await expect(resolveDefaultMonitorLocations(undefined, { monitorType: "website" })).resolves.toEqual(["local"]);
  });

  it("reports a visible configuration error when no location can run uptime checks", async () => {
    locationRegistry.getWorkloadCapableLocationCodes.mockResolvedValue([]);
    const error = await resolveDefaultMonitorLocations("p1", { monitorType: "website" }).catch((e) => e);
    expect(isMonitorLocationResolutionError(error.message)).toBe(true);
    expect(error.message).toContain("uptime checks");
  });

  it("does not escape project restrictions for uptime defaults", async () => {
    locationRegistry.hasProjectLocationRestrictions.mockResolvedValue(true);
    locationRegistry.getProjectAvailableLocationCodes.mockImplementation(
      async (_p: string, workload?: string) => (workload ? [] : ["eu-central"])
    );
    const error = await resolveDefaultMonitorLocations("p1", { monitorType: "website" }).catch((e) => e);
    expect(error.message).toContain("uptime checks");
  });

  it("keeps only browser-capable locations for synthetic monitors", async () => {
    await expect(
      resolveMonitorLocations(config(["eu-central", "us-east"]), "p1", synthetic)
    ).resolves.toEqual(["eu-central"]);
  });

  it("throws a configuration error, not another geography, when no selected location is capable", async () => {
    const error = await resolveMonitorLocations(config(["us-east", "asia-pacific"]), "p1", synthetic).catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(isMonitorLocationResolutionError(error.message)).toBe(true);
    expect(error.message).toContain("browser-capable");
  });

  it("resolves synthetic defaults only within capable locations", async () => {
    locationRegistry.getDefaultLocationCodes.mockResolvedValue(["us-east"]);
    await expect(resolveDefaultMonitorLocations("p1", synthetic)).resolves.toEqual(["eu-central"]);
  });

  it("does not escape project restrictions for synthetic defaults", async () => {
    locationRegistry.hasProjectLocationRestrictions.mockResolvedValue(true);
    locationRegistry.getProjectAvailableLocationCodes.mockImplementation(
      async (_p: string, workload?: string) => (workload ? [] : ["us-east"])
    );
    const error = await resolveDefaultMonitorLocations("p1", synthetic).catch((e) => e);
    expect(isMonitorLocationResolutionError(error.message)).toBe(true);
    expect(error.message).toContain("browser checks");
  });

  it("finds unsupported selections only when the config is enabled and the type is synthetic", async () => {
    await expect(findUnsupportedMonitorLocations(config(["eu-central", "us-east"]), "synthetic_test")).resolves.toEqual(["us-east"]);
    await expect(findUnsupportedMonitorLocations(config(["eu-central", "us-east"]), "website")).resolves.toEqual(["us-east"]);
    expect(unsupportedMonitorLocationsMessage(["us-east"], "website")).toBe("Uptime checks are not available in: us-east");
    await expect(
      findUnsupportedMonitorLocations({ ...config(["us-east"]), enabled: false }, "synthetic_test")
    ).resolves.toEqual([]);
  });

  it("treats a stored legacy string or mixed list like the runtime does, instead of throwing", async () => {
    const legacy = { ...config([]), locations: "us-east" } as unknown as Parameters<typeof findUnsupportedMonitorLocations>[0];
    await expect(findUnsupportedMonitorLocations(legacy, "synthetic_test")).resolves.toEqual([]);
    const mixed = { ...config([]), locations: ["us-east", 5] } as unknown as Parameters<typeof findUnsupportedMonitorLocations>[0];
    await expect(findUnsupportedMonitorLocations(mixed, "synthetic_test")).resolves.toEqual(["us-east"]);
  });

  it("reports selected codes outside the project's allowed locations", async () => {
    locationRegistry.getProjectAvailableLocationCodes.mockResolvedValue(["eu-central"]);
    await expect(
      findLocationsOutsideProject(config(["eu-central", "us-east", "nowhere"]), "p1")
    ).resolves.toEqual(["us-east", "nowhere"]);
    await expect(findLocationsOutsideProject(null, "p1")).resolves.toEqual([]);
    await expect(
      findLocationsOutsideProject({ ...config(["us-east"]), enabled: false }, "p1")
    ).resolves.toEqual([]);
  });
});

describe("sameLocationSelection", () => {
  const { sameLocationSelection } = jest.requireActual("./monitor-location-routing") as typeof import("./monitor-location-routing");
  it("treats a resent saved selection as unchanged, and any change to the codes or the switch as changed", () => {
    const saved = { locationConfig: { enabled: true, locations: ["eu-central"], threshold: 50 } };
    expect(sameLocationSelection({ locationConfig: { enabled: true, locations: ["eu-central"] } }, saved)).toBe(true);
    expect(sameLocationSelection({ locationConfig: { enabled: true, locations: ["us-east"] } }, saved)).toBe(false);
    expect(sameLocationSelection({ locationConfig: { enabled: false, locations: ["eu-central"] } }, saved)).toBe(false);
    expect(sameLocationSelection(undefined, saved)).toBe(false);
  });
});
