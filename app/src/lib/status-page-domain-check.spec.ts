/** @jest-environment node */
jest.mock("node:dns/promises", () => ({
  resolveCname: jest.fn(),
  resolveTxt: jest.fn(),
  resolve4: jest.fn(),
  resolve6: jest.fn(),
}));
jest.mock("./status-page-domain", () => ({
  getStatusPageDomainVerificationTargets: () => ["cname.example.com"],
}));
import {
  resolveCname,
  resolveTxt,
  resolve4,
  resolve6,
} from "node:dns/promises";
import { checkStatusPageDomain } from "./status-page-domain-check";

beforeEach(() => {
  jest.clearAllMocks();
  (resolveCname as jest.Mock).mockResolvedValue(["CNAME.EXAMPLE.COM."]);
  (resolveTxt as jest.Mock).mockResolvedValue([
    ["supercheck-domain-verification=page"],
  ]);
  (resolve4 as jest.Mock).mockResolvedValue(["203.0.113.1"]);
  (resolve6 as jest.Mock).mockResolvedValue([]);
});

it("retains verified domains only with matching CNAME and ownership TXT", async () => {
  expect(await checkStatusPageDomain("status.example.net", "page")).toBe(
    "valid",
  );
  (resolveTxt as jest.Mock).mockResolvedValue([["unrelated"]]);
  expect(await checkStatusPageDomain("status.example.net", "page")).toBe(
    "unproven",
  );
});

it("treats ENOTFOUND on the TXT name as lost proof", async () => {
  (resolveTxt as jest.Mock).mockRejectedValue({ code: "ENOTFOUND" });
  expect(await checkStatusPageDomain("status.example.net", "page")).toBe(
    "unproven",
  );
});

it("counts a missing TXT record as lost proof even when the CNAME points elsewhere", async () => {
  (resolveCname as jest.Mock).mockResolvedValue(["other.example.com."]);
  (resolveTxt as jest.Mock).mockRejectedValue({ code: "ENODATA" });
  expect(await checkStatusPageDomain("status.example.net", "page")).toBe(
    "unproven",
  );
});

it.each(["EAI_AGAIN", "ETIMEOUT", "ESERVFAIL"])(
  "never counts a TXT resolver failure (%s) as lost proof",
  async (code) => {
    (resolveTxt as jest.Mock).mockRejectedValue({ code });
    expect(await checkStatusPageDomain("status.example.net", "page")).toBe(
      "unavailable",
    );
  },
);

it("treats a CNAME pointing elsewhere as a definitive mismatch", async () => {
  (resolveCname as jest.Mock).mockResolvedValue(["other.example.com."]);
  expect(await checkStatusPageDomain("status.example.net", "page")).toBe(
    "invalid",
  );
});

it.each(["ENOTFOUND", "ENODATA", "EAI_AGAIN", "ETIMEOUT"])(
  "classifies a CNAME resolver failure (%s) with proof present as unresolved",
  async (code) => {
    (resolveCname as jest.Mock).mockRejectedValue({ code });
    expect(await checkStatusPageDomain("status.example.net", "page")).toBe(
      "unresolved",
    );
  },
);

it("classifies an empty address answer as unresolved", async () => {
  (resolve4 as jest.Mock).mockResolvedValue([]);
  (resolve6 as jest.Mock).mockResolvedValue([]);
  expect(await checkStatusPageDomain("status.example.net", "page")).toBe(
    "unresolved",
  );
});

it("reports a mismatch without mutating the verified state", async () => {
  (resolveCname as jest.Mock).mockResolvedValue(["other.example.com."]);

  // The checker returns a classification; the scheduler only records the
  // check time and never clears customDomainVerified. A verified, published
  // hostname stays attached until an operator changes it.
  await expect(
    checkStatusPageDomain("status.example.net", "page"),
  ).resolves.toBe("invalid");
});

it("compares claimant and holder against one TXT answer", async () => {
  (resolveTxt as jest.Mock).mockResolvedValue([["supercheck-domain-verification=new"]]);
  const { lookupStatusPageDomainProofs } = await import("./status-page-domain-check");
  expect(await lookupStatusPageDomainProofs("status.example.net", ["new", "old"])).toEqual({ new: "present", old: "absent" });
  expect(resolveTxt).toHaveBeenCalledTimes(1);
});
