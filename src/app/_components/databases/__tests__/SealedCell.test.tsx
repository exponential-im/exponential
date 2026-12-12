import { describe, expect, it, vi } from "vitest";
import { render, screen } from "~/test/test-utils";
import type { PropertyDef } from "~/lib/databases/schema";
import { SealedCell, type SealedCellContext } from "../rounds/SealedCell";

const points: PropertyDef = {
  id: "p",
  name: "Points",
  type: "select",
  options: [
    { id: "o3", name: "3" },
    { id: "o5", name: "5" },
  ],
};
const meant: PropertyDef = { id: "m", name: "Meant", type: "number" };
const names: Record<string, string> = { james: "James Farrell", andi: "Andi Rose" };
const display = { personName: (id: string) => names[id] };

function ctx(overrides: Partial<SealedCellContext> & Pick<SealedCellContext, "cell">): SealedCellContext {
  return {
    roundId: "r",
    roundName: "Sprint",
    viewerId: "james",
    anonymous: false,
    answeredBy: "each",
    afterReveal: "LOCK",
    revealScope: "ROW",
    closed: false,
    canManage: false,
    showRowActions: true,
    ...overrides,
  };
}

describe("SealedCell", () => {
  it("shows someone else's sealed cell as a lock and who it waits for", () => {
    render(
      <SealedCell
        def={meant}
        display={display}
        onAnswer={vi.fn()}
        ctx={ctx({
          answeredBy: "person",
          cell: { propertyId: "m", revealed: false, expectedCount: 1, answeredCount: 0, waitingFor: ["andi"], answeredBy: [], isMine: false },
        })}
      />,
    );
    expect(screen.getByText("Waiting for Andi Rose")).toBeTruthy();
  });

  it("shows your own sealed answer in an editor", () => {
    render(
      <SealedCell
        def={meant}
        display={display}
        onAnswer={vi.fn()}
        ctx={ctx({
          answeredBy: "person",
          cell: { propertyId: "m", revealed: false, expectedCount: 1, answeredCount: 1, isMine: true, mine: 4 },
        })}
      />,
    );
    expect((screen.getByLabelText("Your answer for Meant") as HTMLInputElement).value).toBe("4");
  });

  it("shows revealed answers as chips with the average", () => {
    render(
      <SealedCell
        def={points}
        display={display}
        onAnswer={vi.fn()}
        ctx={ctx({
          cell: {
            propertyId: "p",
            revealed: true,
            expectedCount: 2,
            answeredCount: 2,
            isMine: true,
            mine: "o3",
            answers: [
              { userId: "james", value: "o3" },
              { userId: "andi", value: "o5" },
            ],
          },
        })}
      />,
    );
    expect(screen.getByText(/avg 4/)).toBeTruthy();
    expect(screen.getByTitle("Andi Rose: 5").textContent).toBe("AR 5");
  });
});
