import React, { Suspense } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { getRequirement } from "@/actions/requirements";

jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock("@/actions/requirements", () => ({ getRequirement: jest.fn() }));
jest.mock("@/components/page-breadcrumbs", () => ({ PageBreadcrumbs: () => null }));
jest.mock("@/components/requirements/requirement-form-skeleton", () => ({ RequirementFormSkeleton: () => <p>Loading</p> }));
jest.mock("@/components/requirements/requirement-form", () => ({
  RequirementForm: ({ defaultValues, updatedAt }: { defaultValues: { title: string }; updatedAt: Date }) => (
    <p>{defaultValues.title} {updatedAt.toISOString()}</p>
  ),
}));

import EditRequirementPage from "./page";

const requirement = (title: string, updatedAt: string) => ({ id: "r1", title, tags: [], updatedAt: new Date(updatedAt) });

it("fills the form from this visit's fetch, not from an earlier visit's copy that a save would be refused on", async () => {
  let land: (value: unknown) => void = () => {};
  (getRequirement as jest.Mock).mockReturnValue(new Promise((resolve) => (land = resolve)));
  const client = new QueryClient();
  client.setQueryData(["requirement", "r1"], requirement("Old", "2026-01-01T00:00:00.000Z"));
  const params = Promise.resolve({ id: "r1" });
  await act(async () => {
    render(<QueryClientProvider client={client}><Suspense><EditRequirementPage params={params} /></Suspense></QueryClientProvider>);
  });
  expect(screen.getByText("Loading")).toBeInTheDocument();
  await act(async () => land(requirement("New", "2026-01-02T00:00:00.000Z")));
  expect(await screen.findByText("New 2026-01-02T00:00:00.000Z")).toBeInTheDocument();
  // A copy restored from localStorage would count as fetched on this visit.
  expect(client.getQueryCache().find({ queryKey: ["requirement", "r1"] })?.meta).toEqual({ persist: false });
  client.clear();
});

describe("when the requirement cannot be shown", () => {
  const open = async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const params = Promise.resolve({ id: "r1" });
    await act(async () => {
      render(<QueryClientProvider client={client}><Suspense><EditRequirementPage params={params} /></Suspense></QueryClientProvider>);
    });
  };

  it("offers to try again after a failed load instead of saying it does not exist", async () => {
    (getRequirement as jest.Mock).mockRejectedValueOnce(new Error("connect ECONNREFUSED"));
    await open();
    expect(await screen.findByText("Could not load this requirement")).toBeInTheDocument();
    expect(screen.queryByText(/ECONNREFUSED/)).not.toBeInTheDocument();
    let answer!: () => void;
    (getRequirement as jest.Mock).mockReturnValue(new Promise((resolve) => { answer = () => resolve(requirement("Login", "2026-01-02T00:00:00.000Z")); }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Try again" })); });
    // Still a failed load while it tries again, not a missing requirement.
    expect(screen.getByText("Could not load this requirement")).toBeInTheDocument();
    await act(async () => answer());
    expect(await screen.findByText("Login 2026-01-02T00:00:00.000Z")).toBeInTheDocument();
  });

  it("says so, with a way back, when it does not exist", async () => {
    (getRequirement as jest.Mock).mockResolvedValue(null);
    await open();
    expect(await screen.findByText("This requirement could not be found")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Back to requirements" })).toHaveAttribute("href", "/requirements");
  });
});
