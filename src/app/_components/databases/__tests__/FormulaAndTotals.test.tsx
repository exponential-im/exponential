/**
 * The formula editor and the totals picker (ADR-0089 §4, V9): a formula is
 * checked as it is typed, with the same parser the server runs; a footer
 * cell picks a column's total.
 */
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "~/test/test-utils";

import { formulaProblem, PropertyEditorPopover } from "../PropertyEditorPopover";
import { DatabaseTable } from "../DatabaseTable";
import type { PropertyDef } from "~/lib/databases/schema";

const TITLE = "ptitle000001";
const PRICE = "pprice000001";
const QTY = "pqty00000001";
const TOTAL = "ptotal000001";
const properties: PropertyDef[] = [
  { id: TITLE, name: "Name", type: "title" },
  { id: PRICE, name: "Price", type: "number" },
  { id: QTY, name: "Qty", type: "number" },
];
const total: PropertyDef = {
  id: TOTAL,
  name: "Total",
  type: "formula",
  formula: { expression: { kind: "bin", op: "*", left: { kind: "prop", id: PRICE }, right: { kind: "prop", id: QTY } } },
};

async function openNewFormula(onSubmit: ReturnType<typeof vi.fn>) {
  render(<PropertyEditorPopover target={<span>+</span>} onSubmit={onSubmit} properties={properties} />);
  fireEvent.click(screen.getByRole("button", { name: "Add a property" }));
  fireEvent.change((await screen.findAllByLabelText("Name"))[0]!, { target: { value: "Total" } });
  fireEvent.click(screen.getAllByLabelText("Type")[0]!);
  fireEvent.click(await screen.findByRole("option", { name: "Formula" }));
  return (await screen.findAllByLabelText(/Formula/))[0]! as HTMLTextAreaElement;
}

describe("the formula editor", () => {
  it("shows the parser's error inline and keeps Add disabled until the formula reads", async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const input = await openNewFormula(onSubmit);
    const add = () => screen.getByRole("button", { name: "Add" }) as HTMLButtonElement;
    expect(add().disabled).toBe(true);

    fireEvent.change(input, { target: { value: 'prop("Cost") * 2' } });
    expect(await screen.findByText('No property "Cost" on this database')).toBeTruthy();
    expect(add().disabled).toBe(true);

    fireEvent.change(input, { target: { value: 'prop("price") * prop("Qty")' } });
    await waitFor(() => expect(screen.queryByText(/No property/)).toBeNull());
    expect(add().disabled).toBe(false);
    fireEvent.click(add());
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith({ name: "Total", type: "formula", formula: 'prop("price") * prop("Qty")' }),
    );
  });

  it("editing a formula starts from its text with current names; an unchanged formula is not resent", async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const renamed = properties.map((p) => (p.id === PRICE ? { ...p, name: "Unit price" } : p));
    render(
      <PropertyEditorPopover property={total} target={<span>Total</span>} onSubmit={onSubmit} properties={[...renamed, total]} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit property Total" }));
    const input = (await screen.findAllByLabelText(/Formula/))[0]! as HTMLTextAreaElement;
    expect(input.value).toBe('prop("Unit price") * prop("Qty")');
    // A formula keeps its type.
    expect((screen.getAllByLabelText("Type")[0]! as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ name: "Total", type: "formula" }));
  });

  it("formulaProblem catches a cycle through the property being edited", () => {
    const a: PropertyDef = { id: "fa", name: "A", type: "formula", formula: { expression: { kind: "prop", id: TOTAL } } };
    expect(formulaProblem('prop("A") + 1', [...properties, total, a], total)).toBe('The formula would refer to itself through "Total"');
    expect(formulaProblem("", properties)).toBeNull();
  });
});

describe("the totals footer", () => {
  const database = { titlePropertyId: TITLE, properties: [...properties, total] };
  const rows = [
    { id: "r1", title: "Sink", values: { [PRICE]: 450, [QTY]: 2, [TOTAL]: 900 }, createdById: "u1", createdAt: "2026-11-30T00:00:00Z", updatedAt: "2026-11-30T00:00:00Z" },
  ];
  const view = { filters: [], hiddenPropertyIds: [], propertyOrder: [], totals: { [TOTAL]: "sum" as const } };

  it("shows each total with its function, grouped; a reader gets no picker", () => {
    render(
      <DatabaseTable database={database} rows={rows} columns={[TITLE, PRICE, TOTAL]} view={view} totals={{ [TOTAL]: 12345.678 }} />,
    );
    const footer = screen.getByTestId("database-totals");
    expect(footer.textContent).toContain("Sum 12,345.68");
    expect(screen.queryByRole("button", { name: /Total for/ })).toBeNull();
  });

  it("an editor picks a total per column: number columns get sum and average, the title only count; None clears", async () => {
    const onChangeTotal = vi.fn();
    render(
      <DatabaseTable
        database={database}
        rows={rows}
        columns={[TITLE, PRICE, TOTAL]}
        view={{ ...view, totals: {} }}
        editable
        onAddProperty={vi.fn()}
        onUpdateProperty={vi.fn()}
        onWriteCell={vi.fn()}
        onChangeTotal={onChangeTotal}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Total for Price" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Average" }));
    expect(onChangeTotal).toHaveBeenCalledWith(PRICE, "avg");

    fireEvent.click(screen.getByRole("button", { name: "Total for Name" }));
    // The Price menu may still be closing; read the Name menu alone.
    const menu = screen.getByRole("button", { name: "Total for Name" }).getAttribute("aria-controls")!;
    const nameMenu = await waitFor(() => {
      const el = document.getElementById(menu);
      if (!el) throw new Error("the Name menu is not open yet");
      return el;
    });
    const items = [...nameMenu.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent?.replace("✓", "").trim());
    expect(items).toEqual(["None", "Count"]);
    fireEvent.click(nameMenu.querySelector('[role="menuitem"]')!);
    expect(onChangeTotal).toHaveBeenLastCalledWith(TITLE, null);
  });
});
