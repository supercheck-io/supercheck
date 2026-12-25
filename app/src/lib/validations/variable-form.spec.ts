/** @jest-environment node */
import { readVariableForm } from "./variable";

describe("readVariableForm", () => {
  const read = (parts: Record<string, string | File>) => {
    const body = new FormData();
    for (const [name, value] of Object.entries(parts)) body.append(name, value);
    return readVariableForm(new Request("http://localhost", { method: "POST", body }));
  };
  const file = new File(["a,b"], "users.csv");

  it("reads the parts, and null for one that is missing", async () => {
    expect(await read({ key: "USERS", description: "d", file })).toMatchObject({ key: "USERS", description: "d", file: { name: "users.csv" } });
    expect(await read({ key: "USERS" })).toEqual({ key: "USERS", description: null, file: null });
  });

  it.each([
    ["a file sent as text", { file: "a,b" }],
    ["a description sent as a file", { description: file }],
    ["a name sent as a file", { key: file }],
    ["a NUL character in the description", { description: "a\u0000b" }],
    ["a NUL character in the file name", { file: new File(["a"], "a\u0000.csv") }],
  ])("refuses %s", async (_name, parts) => {
    expect(await read(parts as Record<string, string | File>)).toBeNull();
  });

  it("refuses a body that is not a form", async () => {
    expect(await readVariableForm(new Request("http://localhost", { method: "POST", body: "{}" }))).toBeNull();
  });
});
