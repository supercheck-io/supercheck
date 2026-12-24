import { render, screen } from "@testing-library/react";
import type { CellContext } from "@tanstack/react-table";

import type { SreServiceListItem } from "@/actions/sre-services";
import { columns } from "./columns";

const ownerColumn = columns.find((column) => column.id === "ownerTeam")! as {
  accessorFn: (service: SreServiceListItem, index: number) => string | null;
  cell: (ctx: CellContext<SreServiceListItem, unknown>) => React.ReactNode;
};

describe("services Owner column", () => {
  it.each([
    [{ ownerTeam: "Checkout team", ownerName: "Pat Lab" }, "Checkout team"],
    [{ ownerTeam: null, ownerName: "Pat Lab" }, "Pat Lab"],
    [{ ownerTeam: null, ownerName: null }, "Unassigned"],
  ])("shows %j as %s", (owner, shown) => {
    const original = { id: "s1", ...owner } as SreServiceListItem;
    render(<>{ownerColumn.cell({ row: { original, getValue: () => ownerColumn.accessorFn(original, 0) } } as unknown as CellContext<SreServiceListItem, unknown>)}</>);
    expect(screen.getByText(shown)).toBeInTheDocument();
  });
});
