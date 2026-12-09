/**
 * Editing a Decision in place (ticket 1049): saves write the cache first and
 * put it back when the server refuses, a statement edit asks before it
 * clears approvals, and the status badge opens the same lifecycle menu, so
 * accepting still waits on required approvers (ADR-0090).
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "~/test/test-utils";
import "@testing-library/jest-dom/vitest";

interface MutationOptions {
  onMutate?: (input: Record<string, unknown>) => Promise<unknown>;
  onError?: (error: { message: string }, input: unknown, context: unknown) => void;
}

const state = vi.hoisted(() => ({
  updateOptions: null as MutationOptions | null,
  statusOptions: null as MutationOptions | null,
  mutateAsync: vi.fn(),
  mutate: vi.fn(),
  cache: {
    snapshot: vi.fn(),
    restore: vi.fn(),
    patch: vi.fn(),
  },
}));

const invalidate = () => Promise.resolve();
vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      decision: {
        get: { invalidate },
        list: { invalidate },
        listEvents: { invalidate },
        listForMeeting: { invalidate },
        outboundPosts: { invalidate },
      },
    }),
    decision: {
      update: {
        useMutation: (options: MutationOptions) => {
          state.updateOptions = options;
          return { mutateAsync: state.mutateAsync, isPending: false };
        },
      },
      setStatus: {
        useMutation: (options: MutationOptions) => {
          state.statusOptions = options;
          return { mutate: state.mutate, isPending: false };
        },
      },
      list: { useQuery: () => ({ data: [] }) },
    },
  },
}));
vi.mock("../useDecisionCache", () => ({ useDecisionCache: () => state.cache }));
vi.mock("~/app/_components/shared/MarkdownFieldEditor", () => ({
  MarkdownFieldEditor: () => <div data-testid="body-editor" />,
}));
vi.mock("@mantine/notifications", () => ({ notifications: { show: vi.fn() } }));

import { DecisionHeadingFields, DecisionStatementField, DecisionTitleField } from "../DecisionInlineFields";
import { DecisionStatusMenu } from "../DecisionStatusMenu";

beforeEach(() => {
  state.mutateAsync.mockReset().mockResolvedValue({});
  state.mutate.mockReset();
  state.cache.snapshot.mockReset().mockResolvedValue("snap");
  state.cache.restore.mockReset();
  state.cache.patch.mockReset();
});

function edit(label: string, value: string) {
  const field = screen.getByLabelText(label);
  fireEvent.change(field, { target: { value } });
  fireEvent.blur(field);
}

describe("decision title and statement", () => {
  it("saves a new title through decision.update", () => {
    render(<DecisionTitleField workspaceId="ws" decisionId="d1" title="Old" />);
    edit("Decision title", "New outcome");
    expect(state.mutateAsync).toHaveBeenCalledWith({ workspaceId: "ws", decisionId: "d1", title: "New outcome" });
  });

  it("warns about a long title while it is typed, before it is saved", () => {
    render(<DecisionTitleField workspaceId="ws" decisionId="d1" title="Old" />);
    expect(screen.queryByText(/words\. Try/)).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Decision title"), {
      target: { value: "one two three four five six seven eight" },
    });
    expect(screen.getByText(/^8 words\. Try 6 or fewer/)).toBeInTheDocument();
    expect(state.mutateAsync).not.toHaveBeenCalled();
  });

  it("clears the title when it is emptied", () => {
    render(<DecisionTitleField workspaceId="ws" decisionId="d1" title="Old" />);
    edit("Decision title", "");
    expect(state.mutateAsync).toHaveBeenCalledWith({ workspaceId: "ws", decisionId: "d1", title: null });
  });

  it("writes the cache before the server answers and puts it back on refusal", async () => {
    render(<DecisionTitleField workspaceId="ws" decisionId="d1" title="Old" />);
    const context = await state.updateOptions!.onMutate!({ workspaceId: "ws", decisionId: "d1", statement: "New" });
    expect(state.cache.patch).toHaveBeenCalledWith("d1", { statement: "New" });
    state.updateOptions!.onError!({ message: "nope" }, {}, context);
    expect(state.cache.restore).toHaveBeenCalledWith("snap");
  });

  it("saves a statement straight away when no approver has answered", () => {
    render(
      <DecisionStatementField
        workspaceId="ws"
        decisionId="d1"
        statement="Old question?"
        approvers={[{ label: "Ana", state: "PENDING" }]}
      />,
    );
    edit("Decision statement", "New question?");
    expect(state.mutateAsync).toHaveBeenCalledWith({ workspaceId: "ws", decisionId: "d1", statement: "New question?" });
  });

  it("asks before a statement edit clears approvals, and keeps the old text on cancel", async () => {
    render(
      <DecisionStatementField
        workspaceId="ws"
        decisionId="d1"
        statement="Old question?"
        approvers={[{ label: "Ana", state: "APPROVED" }]}
      />,
    );
    edit("Decision statement", "New question?");
    expect(await screen.findByText(/Ana already answered this statement/)).toBeInTheDocument();
    expect(state.mutateAsync).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Keep the old statement" }));
      await Promise.resolve();
    });
    expect(state.mutateAsync).not.toHaveBeenCalled();
    await waitFor(() =>
      expect((screen.getByLabelText("Decision statement") as HTMLTextAreaElement).value).toBe("Old question?"),
    );
  });

  it("saves the statement once the person confirms", async () => {
    render(
      <DecisionStatementField
        workspaceId="ws"
        decisionId="d1"
        statement="Old question?"
        approvers={[{ label: "Ana", state: "DECLINED" }]}
      />,
    );
    edit("Decision statement", "New question?");
    fireEvent.click(await screen.findByRole("button", { name: "Change it" }));
    await waitFor(() =>
      expect(state.mutateAsync).toHaveBeenCalledWith({ workspaceId: "ws", decisionId: "d1", statement: "New question?" }),
    );
  });
});

describe("untitled decision heading", () => {
  it("reads by its statement and offers Add a title", () => {
    render(
      <DecisionHeadingFields workspaceId="ws" decisionId="d1" title={null} statement="Which router?" approvers={[]} />,
    );
    expect(screen.queryByLabelText("Decision title")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Decision statement")).toHaveValue("Which router?");
    fireEvent.click(screen.getByRole("button", { name: "Add a title" }));
    expect(screen.getByLabelText("Decision title")).toHaveFocus();
  });

  it("closes the title field again when it is left empty", () => {
    render(
      <DecisionHeadingFields workspaceId="ws" decisionId="d1" title={null} statement="Which router?" approvers={[]} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Add a title" }));
    fireEvent.blur(screen.getByLabelText("Decision title"));
    expect(screen.queryByLabelText("Decision title")).not.toBeInTheDocument();
    expect(state.mutateAsync).not.toHaveBeenCalled();
  });

  it("shows a titled decision's title and statement fields", () => {
    render(
      <DecisionHeadingFields workspaceId="ws" decisionId="d1" title="Text place wins" statement="Which router?" approvers={[]} />,
    );
    expect(screen.getByLabelText("Decision title")).toHaveValue("Text place wins");
    expect(screen.queryByRole("button", { name: "Add a title" })).not.toBeInTheDocument();
  });
});

describe("status from the badge", () => {
  const decision = { id: "d1", label: "D-0351", status: "OPEN" as const };

  it("opens the lifecycle menu from the status badge", async () => {
    render(
      <DecisionStatusMenu workspaceId="ws" decision={decision} badge={{ label: "Open", color: "gray" }} />,
    );
    fireEvent.click(screen.getByLabelText("Status: Open. Change status"));
    fireEvent.click(await screen.findByText("Mark proposed"));
    expect(state.mutate).toHaveBeenCalledWith({ workspaceId: "ws", decisionId: "d1", status: "PROPOSED" });
  });

  it("keeps accepting disabled while a required approver has not approved", async () => {
    render(
      <DecisionStatusMenu
        workspaceId="ws"
        decision={decision}
        badge={{ label: "Open", color: "gray" }}
        acceptBlockedReason="Waiting on Ana"
      />,
    );
    fireEvent.click(screen.getByLabelText("Status: Open. Change status"));
    const accept = (await screen.findByText("Mark accepted")).closest("button");
    expect(accept).toBeDisabled();
    expect(screen.getByText("Waiting on Ana")).toBeInTheDocument();
  });

  it("moves the badge at once and back when the server refuses", async () => {
    render(<DecisionStatusMenu workspaceId="ws" decision={decision} badge={{ label: "Open", color: "gray" }} />);
    const context = await state.statusOptions!.onMutate!({ workspaceId: "ws", decisionId: "d1", status: "ACCEPTED" });
    expect(state.cache.patch).toHaveBeenCalledWith("d1", { status: "ACCEPTED" });
    state.statusOptions!.onError!({ message: "Waiting on Ana" }, {}, context);
    expect(state.cache.restore).toHaveBeenCalledWith("snap");
  });
});
