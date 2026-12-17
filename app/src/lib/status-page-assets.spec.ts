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

describe("pruneStatusPageLogosQuietly", () => {
  const listObjectsNewestFirst = jest.fn();
  const deleteObjectsBatch = jest.fn();
  const P = "status-pages/page-1/logo/";
  const at = (name: string, ageMs: number) => ({ key: `${P}${name}.png`, lastModified: new Date(Date.now() - ageMs) });
  const DAY = 86_400_000;
  const findFirst = jest.fn();
  beforeEach(() => {
    jest.resetModules();
    findFirst.mockReset().mockResolvedValue({ transactionalLogo: null });
    jest.doMock("@/utils/db", () => ({ db: { query: { statusPages: { findFirst: (...a: unknown[]) => findFirst(...a) } } } }));
    jest.doMock("@/lib/s3-cleanup", () => ({
      createS3CleanupService: () => ({ bucket: () => "status-bucket", listObjectsNewestFirst, deleteObjectsBatch, destroy }),
    }));
  });

  it("on upload keeps the newest 3 logos and deletes older ones", async () => {
    listObjectsNewestFirst.mockResolvedValue([at("e", 0), at("d", DAY), at("c", 2 * DAY), at("b", 3 * DAY), at("a", 4 * DAY)]);
    const { pruneStatusPageLogosQuietly } = await import("./status-page-assets");
    await pruneStatusPageLogosQuietly("page-1", { current: `status-bucket/${P}e.png` });
    expect(listObjectsNewestFirst).toHaveBeenCalledWith("status-bucket", P);
    expect(deleteObjectsBatch).toHaveBeenCalledWith("status-bucket", [`${P}b.png`, `${P}a.png`]);
  });

  it("never trims a logo uploaded moments ago, so an in-flight upload cannot lose its object", async () => {
    listObjectsNewestFirst.mockResolvedValue([at("d", 0), at("c", 1000), at("b", 2000), at("inflight", 60_000), at("old", DAY)]);
    const { pruneStatusPageLogosQuietly } = await import("./status-page-assets");
    await pruneStatusPageLogosQuietly("page-1", { current: `status-bucket/${P}d.png` });
    expect(deleteObjectsBatch).toHaveBeenCalledWith("status-bucket", [`${P}old.png`]);
  });

  it("never deletes the current logo even if clock skew ranks it old", async () => {
    listObjectsNewestFirst.mockResolvedValue([at("b", 0), at("c", DAY), at("d", 2 * DAY), at("cur", 3 * DAY)]);
    const { pruneStatusPageLogosQuietly } = await import("./status-page-assets");
    await pruneStatusPageLogosQuietly("page-1", { current: `status-bucket/${P}cur.png` });
    expect(deleteObjectsBatch).not.toHaveBeenCalled();
  });

  it("on reset deletes a logo uploaded moments ago, but keeps an older one", async () => {
    listObjectsNewestFirst.mockResolvedValue([at("new", 60_000), at("old", DAY)]);
    const { pruneStatusPageLogosQuietly } = await import("./status-page-assets");
    await pruneStatusPageLogosQuietly("page-1", { removed: `status-bucket/${P}new.png` });
    expect(deleteObjectsBatch).toHaveBeenCalledWith("status-bucket", [`${P}new.png`]);
    deleteObjectsBatch.mockClear();
    await pruneStatusPageLogosQuietly("page-1", { removed: `status-bucket/${P}old.png` });
    expect(deleteObjectsBatch).not.toHaveBeenCalled();
  });

  it("ignores references outside the page's own logo prefix", async () => {
    listObjectsNewestFirst.mockResolvedValue([at("new", 0)]);
    const { pruneStatusPageLogosQuietly } = await import("./status-page-assets");
    await pruneStatusPageLogosQuietly("page-1", { removed: "status-bucket/status-pages/other/logo/new.png" });
    expect(deleteObjectsBatch).not.toHaveBeenCalled();
  });

  it("keeps a logo the database still references, even when older than the newest 3 or just removed", async () => {
    listObjectsNewestFirst.mockResolvedValue([at("d", 0), at("c", DAY), at("b", 2 * DAY), at("a", 3 * DAY)]);
    findFirst.mockResolvedValue({ transactionalLogo: `status-bucket/${P}a.png` });
    const { pruneStatusPageLogosQuietly } = await import("./status-page-assets");
    await pruneStatusPageLogosQuietly("page-1", { current: `status-bucket/${P}d.png` });
    expect(deleteObjectsBatch).not.toHaveBeenCalled();
    listObjectsNewestFirst.mockResolvedValue([at("new", 60_000)]);
    findFirst.mockResolvedValue({ transactionalLogo: `status-bucket/${P}new.png` });
    await pruneStatusPageLogosQuietly("page-1", { removed: `status-bucket/${P}new.png` });
    expect(deleteObjectsBatch).not.toHaveBeenCalled();
  });

  it("never throws when listing fails", async () => {
    const log = jest.spyOn(console, "error").mockImplementation(() => {});
    listObjectsNewestFirst.mockRejectedValue(new Error("s3 down"));
    const { pruneStatusPageLogosQuietly } = await import("./status-page-assets");
    await expect(pruneStatusPageLogosQuietly("page-1", { current: `status-bucket/${P}e.png` })).resolves.toBeUndefined();
    log.mockRestore();
  });
});
