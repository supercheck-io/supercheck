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
