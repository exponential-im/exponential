/**
 * The view tabs on a database block (ADR-0089 §1): one tab per named view;
 * a click switches the block, the active tab's menu renames, duplicates and
 * deletes, "+" adds a view. Readers can switch but not change views.
 */
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "~/test/test-utils";

import { nextViewName, ViewTabs, type ViewTabsProps } from "../ViewTabs";
import type { DatabaseView } from "~/lib/databases/schema";

const view = (id: string, name: string): DatabaseView => ({
  id,
  name,
  layout: "table",
  filters: [],
  hiddenPropertyIds: [],
  propertyOrder: [],
});
const VIEWS = [view("v1", "Table"), view("v2", "Sinks")];

function setup(overrides: Partial<ViewTabsProps> = {}) {
  const props: ViewTabsProps = {
    views: VIEWS,
    activeViewId: "v1",
    editable: true,
    onSelect: vi.fn(),
    onRename: vi.fn(),
    onDuplicate: vi.fn(),
    onDelete: vi.fn(),
    onAdd: vi.fn(),
    ...overrides,
  };
  render(<ViewTabs {...props} />);
  return props;
}

describe("ViewTabs", () => {
  it("shows one tab per view, the block's view selected; clicking another switches to it", () => {
    const props = setup();
    const tabs = screen.getAllByRole("tab");
    expect(tabs.map((t) => t.textContent)).toEqual(["Table", "Sinks"]);
    expect(screen.getByRole("tab", { name: "Table" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(screen.getByRole("tab", { name: "Sinks" }));
    expect(props.onSelect).toHaveBeenCalledWith("v2");
  });

  it("the active tab's menu renames (Enter commits), duplicates and deletes", async () => {
    const props = setup({ activeViewId: "v2" });
    fireEvent.click(screen.getByRole("tab", { name: "Sinks" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Rename" }));
    const input = await screen.findByLabelText("View name");
    fireEvent.change(input, { target: { value: "Basins" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(props.onRename).toHaveBeenCalledWith("v2", "Basins");

    fireEvent.click(screen.getByRole("tab", { name: "Sinks" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Duplicate" }));
    expect(props.onDuplicate).toHaveBeenCalledWith("v2");

    fireEvent.click(screen.getByRole("tab", { name: "Sinks" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete view" }));
    expect(props.onDelete).toHaveBeenCalledWith("v2");
  });

  it("the last view cannot be deleted", async () => {
    setup({ views: [view("v1", "Table")] });
    fireEvent.click(screen.getByRole("tab", { name: "Table" }));
    expect(await screen.findByRole("menuitem", { name: "Rename" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Delete view" })).toBeNull();
  });

  it("+ adds a table view; board and gallery are not offered yet", async () => {
    const props = setup();
    fireEvent.click(screen.getByRole("button", { name: "Add view" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Table" }));
    expect(props.onAdd).toHaveBeenCalledWith("table");
    fireEvent.click(screen.getByRole("button", { name: "Add view" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Board/ }));
    expect(props.onAdd).toHaveBeenCalledTimes(1);
  });

  it("a reader can switch views but gets no menu and no +", () => {
    const props = setup({ editable: false });
    expect(screen.queryByRole("button", { name: "Add view" })).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Table" }));
    expect(screen.queryByRole("menuitem", { name: "Rename" })).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Sinks" }));
    expect(props.onSelect).toHaveBeenCalledWith("v2");
  });

  it("names a new view after its layout, numbering past names already taken", () => {
    expect(nextViewName([{ name: "Sinks" }], "Table")).toBe("Table");
    expect(nextViewName([{ name: "Table" }, { name: "table 2" }], "Table")).toBe("Table 3");
  });
});
