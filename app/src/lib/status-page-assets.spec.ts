const deletePrefix = jest.fn();
const destroy = jest.fn();
jest.mock("@/lib/s3-cleanup", () => ({
  createS3CleanupService: () => ({ bucket: () => "status-bucket", deletePrefix: (...a: unknown[]) => deletePrefix(...a), destroy }),
}));
import { deleteStatusPageAssetsQuietly } from "./status-page-assets";

beforeEach(() => jest.clearAllMocks());

it("deletes everything under the status page's prefix", async () => {
  deletePrefix.mockResolvedValue({ success: true });
  await deleteStatusPageAssetsQuietly("page-1");
  expect(deletePrefix).toHaveBeenCalledWith("status-bucket", "status-pages/page-1/");
  expect(destroy).toHaveBeenCalled();
});

it("never throws when storage fails", async () => {
  const log = jest.spyOn(console, "error").mockImplementation(() => {});
  deletePrefix.mockRejectedValue(new Error("s3 down"));
  await expect(deleteStatusPageAssetsQuietly("page-1")).resolves.toBeUndefined();
  expect(destroy).toHaveBeenCalled();
  log.mockRestore();
});

describe("deleteStatusPageImagesQuietly", () => {
  const deleteObjectsBatch = jest.fn();
  beforeEach(() => {
    jest.resetModules();
    jest.doMock("@/lib/s3-cleanup", () => ({
      createS3CleanupService: () => ({ bucket: () => "status-bucket", deleteObjectsBatch: (...a: unknown[]) => deleteObjectsBatch(...a), destroy }),
    }));
  });

  it("deletes only the given keys under the page's own prefix", async () => {
    const { deleteStatusPageImagesQuietly } = await import("./status-page-assets");
    await deleteStatusPageImagesQuietly("page-1", [
      "status-bucket/status-pages/page-1/logo/a.png",
      "status-bucket/status-pages/other/logo/b.png",
      "elsewhere/status-pages/page-1/logo/c.png",
      null,
    ]);
    expect(deleteObjectsBatch).toHaveBeenCalledWith("status-bucket", ["status-pages/page-1/logo/a.png"]);
  });

  it("does nothing without references", async () => {
    const { deleteStatusPageImagesQuietly } = await import("./status-page-assets");
    await deleteStatusPageImagesQuietly("page-1", [null, undefined]);
    expect(deleteObjectsBatch).not.toHaveBeenCalled();
  });
});

describe("storage setup failures", () => {
  it("never rejects when the S3 service cannot even be created", async () => {
    jest.resetModules();
    jest.doMock("@/lib/s3-cleanup", () => ({ createS3CleanupService: () => { throw new Error("no config"); } }));
    const log = jest.spyOn(console, "error").mockImplementation(() => {});
    const { deleteStatusPageAssetsQuietly, deleteStatusPageImagesQuietly } = await import("./status-page-assets");
    await expect(deleteStatusPageAssetsQuietly("page-1")).resolves.toBeUndefined();
    await expect(deleteStatusPageImagesQuietly("page-1", ["x"])).resolves.toBeUndefined();
    log.mockRestore();
  });
});
