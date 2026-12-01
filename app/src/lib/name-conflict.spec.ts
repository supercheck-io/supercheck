const mockLimit = jest.fn();
const mockWhere = jest.fn(() => ({ limit: mockLimit }));
jest.mock("@/utils/db", () => ({ db: { select: () => ({ from: () => ({ where: mockWhere }) }) } }));

import { duplicateNameError } from "./name-conflict";

beforeEach(() => jest.clearAllMocks());

it("names the clash and asks for a different name", async () => {
  mockLimit.mockResolvedValueOnce([{ id: "other" }]);
  expect(await duplicateNameError("test", "p1", "  Checkout  ")).toBe(
    'A test named "Checkout" already exists in this project. Choose a different name.',
  );
});

it("allows a name no other item uses", async () => {
  mockLimit.mockResolvedValueOnce([]);
  expect(await duplicateNameError("job", "p1", "Nightly")).toBeNull();
});

// Legacy duplicates must stay editable: saving with the current name never queries.
it("allows keeping the current name, ignoring case and spaces", async () => {
  expect(await duplicateNameError("job", "p1", " nightly ", { id: "j1", name: "Nightly" })).toBeNull();
  expect(mockWhere).not.toHaveBeenCalled();
});

it("checks a rename against the other items", async () => {
  mockLimit.mockResolvedValueOnce([{ id: "j2" }]);
  expect(await duplicateNameError("job", "p1", "Hourly", { id: "j1", name: "Nightly" })).toMatch(/A job named "Hourly"/);
});
