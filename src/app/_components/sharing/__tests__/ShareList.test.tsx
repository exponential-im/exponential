/**
 * The one Share list (ADR-0092), rendered the way the Page popover, the
 * Meeting popover and the Add Meeting modal render it: from plain props.
 */

import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "~/test/test-utils";
import "@testing-library/jest-dom/vitest";

import {
  ShareList,
  shareMemberOptions,
  type ShareAudience,
  type ShareListProps,
} from "../ShareList";

const AUDIENCE: ShareAudience = {
  workspaceName: "CLEAR",
  project: null,
  isInviteOnly: false,
  isPublicProject: false,
  total: 29,
  people: [{ id: "u1", name: "Ada", image: null }],
  includesAdminEscapeHatch: false,
};

function setup(overrides: Partial<ShareListProps> = {}) {
  const handlers = {
    onAdd: vi.fn(),
    onRoleChange: vi.fn(),
    onRemove: vi.fn(),
    onRestrictChange: vi.fn(),
  };
  render(
    <ShareList
      noun="meeting"
      testIdPrefix="meeting"
      audience={AUDIENCE}
      grantees={[]}
      canShare
      canManage
      memberOptions={[{ value: "u2", label: "Grace" }]}
      {...handlers}
      {...overrides}
    />,
  );
  return handlers;
}

describe("ShareList", () => {
  it("names the item and says who sees it through the workspace", () => {
    setup();
    expect(screen.getByText("Who can see this meeting")).toBeInTheDocument();
    expect(screen.getByText("Everyone in CLEAR")).toBeInTheDocument();
    expect(screen.getByText("29 people in all")).toBeInTheDocument();
  });

  it("says a restricted item is for the people listed, and that nobody is yet", () => {
    setup({ audience: { ...AUDIENCE, isInviteOnly: true, total: 1 } });
    expect(screen.getByText("Only people listed")).toBeInTheDocument();
    expect(screen.getByText("Restricted · 1 person in all")).toBeInTheDocument();
    expect(screen.getByText("Nobody else can see this meeting yet.")).toBeInTheDocument();
  });

  it("leaves the count out of a draft whose audience is not known yet", () => {
    setup({
      audience: {
        ...AUDIENCE,
        project: { name: "Launch", isRestricted: true },
        total: null,
        people: [],
      },
    });
    expect(screen.getByText("Members of Launch")).toBeInTheDocument();
    expect(screen.getByText("Restricted project")).toBeInTheDocument();
  });

  it("says a personal item is only the owner's", () => {
    setup({
      audience: { ...AUDIENCE, workspaceName: null, total: null, people: [] },
      canShare: false,
      canManage: false,
    });
    expect(screen.getByText("Only you")).toBeInTheDocument();
    expect(screen.queryByTestId("meeting-add-people")).not.toBeInTheDocument();
  });

  it("flips the restrict switch for the owner", () => {
    const { onRestrictChange } = setup();
    fireEvent.click(screen.getByTestId("meeting-restrict-switch"));
    expect(onRestrictChange).toHaveBeenCalledWith(true);
  });

  it("locks the restrict switch for someone who is not the owner", () => {
    setup({ canManage: false });
    expect(screen.getByTestId("meeting-restrict-switch")).toBeDisabled();
    expect(screen.getByText("Only the meeting's owner can change this.")).toBeInTheDocument();
  });

  it("locks the restrict switch while something blocks restricting", () => {
    setup({ restrictBlockedReason: "This meeting is the recording of a ceremony." });
    expect(screen.getByTestId("meeting-restrict-switch")).toBeDisabled();
  });

  it("lists the people it is shared with and removes one the viewer may change", () => {
    const { onRemove } = setup({
      grantees: [
        {
          id: "u2",
          name: "Grace",
          image: null,
          email: null,
          role: "viewer",
          isWorkspaceMember: true,
          canChange: true,
        },
        {
          id: "u3",
          name: "Linus",
          image: null,
          email: null,
          role: "editor",
          isWorkspaceMember: false,
          canChange: false,
        },
      ],
    });
    expect(screen.getByText("Shared with")).toBeInTheDocument();
    // A row the viewer may not change shows its role as text and no controls.
    expect(screen.getAllByLabelText("Role for Grace").length).toBeGreaterThan(0);
    expect(screen.queryByLabelText("Role for Linus")).not.toBeInTheDocument();
    expect(screen.getByText("Left the workspace — no access")).toBeInTheDocument();
    expect(screen.queryByLabelText("Remove Linus")).not.toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("Remove Grace"));
    expect(onRemove).toHaveBeenCalledWith("u2");
  });

  it("hides Add people from someone who cannot share", () => {
    setup({ canShare: false });
    expect(screen.queryByTestId("meeting-add-people")).not.toBeInTheDocument();
  });
});

describe("shareMemberOptions", () => {
  it("drops the owner, the viewer, people already listed and duplicates", () => {
    const members = [
      { id: "owner", name: "Owner", email: null },
      { id: "me", name: "Me", email: null },
      { id: "u1", name: "Ada", email: null },
      { id: "u1", name: "Ada", email: null },
      { id: "u2", name: null, email: "grace@example.com" },
      { id: "u3", name: "Linus", email: null },
    ];
    expect(shareMemberOptions(members, ["owner", "me", "u3", undefined, null])).toEqual([
      { value: "u1", label: "Ada" },
      { value: "u2", label: "grace@example.com" },
    ]);
  });
});
