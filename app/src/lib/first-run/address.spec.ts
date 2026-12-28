/** @jest-environment node */
import { lookup as realLookup } from "node:dns/promises";

jest.mock("node:dns/promises", () => ({ lookup: jest.fn() }));

import { addressProblem } from "./address";

const lookup = realLookup as unknown as jest.Mock;
const failsWith = (code: string) => lookup.mockRejectedValue(Object.assign(new Error(code), { code }));

beforeEach(() => {
  lookup.mockReset().mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
});

describe("addressProblem", () => {
  it("accepts a public page", async () => {
    expect(await addressProblem("https://example.com/checkout")).toBeNull();
  });

  it("says a name that does not exist can't be found, with the host that was typed", async () => {
    failsWith("ENOTFOUND");
    expect(await addressProblem("https://harbourgoods.example")).toBe("We can't find harbourgoods.example. Check the spelling.");
  });

  it("does not call a slow or failing name server a typo", async () => {
    failsWith("EAI_AGAIN");
    expect(await addressProblem("https://example.com")).toBeNull();
  });

  it.each(["http://127.0.0.1", "http://10.0.0.5/admin", "http://169.254.169.254/latest", "http://localhost:3000"])("refuses the private address %s", async (url) => {
    expect(await addressProblem(url)).toMatch(/private network|full web address/);
  });

  it("refuses a public name that points at a private address", async () => {
    lookup.mockResolvedValue([{ address: "10.0.0.5", family: 4 }]);
    expect(await addressProblem("https://internal.example.com")).toMatch(/private network/);
  });

  it("refuses text that is not a web address", async () => {
    expect(await addressProblem("ftp://example.com")).toMatch(/full web address/);
  });
});
