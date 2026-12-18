"use client";

import { Badge, Select, Tabs, Text, Title } from "@mantine/core";
import { IconBell, IconHourglass, IconListCheck, IconRobot } from "@tabler/icons-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { DocsHelpLink } from "~/app/_components/docs/DocsHelpLink";
import { NotificationsTab } from "~/app/_components/inbox/NotificationsTab";
import { WaitingOnMeTab } from "~/app/_components/inbox/WaitingOnMeTab";
import { DelegatedTab } from "~/app/_components/inbox/DelegatedTab";
import { useInboxCounts } from "~/hooks/useInboxCounts";
import { api } from "~/trpc/react";
import { useSidebarActionCounts } from "~/hooks/useSidebarActionCounts";
import { Actions } from "./Actions";
// The wsa-card / wsa-item row styles, shared with the home page's
// "Needs your attention" card.
import "~/app/_components/home/activity/activity-home.css";

const TABS = ["notifications", "waiting", "delegated", "actions"] as const;
type InboxTab = (typeof TABS)[number];

function parseTab(value: string | null): InboxTab {
  return TABS.find((tab) => tab === value) ?? "notifications";
}

const SUBTITLES: Record<InboxTab, string> = {
  notifications: "Assignments, mentions, due dates and meeting updates",
  waiting: "Decisions, reviews, QA tickets and overdue actions that need you",
  delegated: "Actions your assistant is working on or has finished for you",
  actions: "Actions without a date or project assigned",
};

function TabCount({ count }: { count: number | undefined }) {
  if (!count) return null;
  return (
    <Badge size="xs" variant="light" circle={count < 10}>
      {count}
    </Badge>
  );
}

/**
 * `/inbox` — one place to clear what needs you, across every workspace.
 * Four tabs, each cleared its own way: Notifications (read them), Waiting on
 * me (act on them), Delegated (review what your assistant did, ADR-0067),
 * Actions (give them a date or project). The tab lives in
 * `?tab=`; Notifications is the default. The "My activity" history is
 * deliberately not here — it never clears — it's the "Mine" filter on
 * `/activity`.
 *
 * A workspace filter in `?workspace=` (an id, as on a person's page)
 * narrows every tab to one workspace; without it, all of them. The tab
 * counts stay totals across workspaces, the same numbers as the sidebar
 * badge.
 *
 * The `activity-layout` wrapper supplies the milestone chip's text colour,
 * the one colour the shared row styles do not take from the shared tokens.
 */
export function InboxPageContent() {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const tab = parseTab(searchParams.get("tab"));
  const { waiting, delegated } = useInboxCounts();
  // Every unread notification, summaries included — the tab counts what its
  // Unread list shows; only the sidebar badge leaves summaries out.
  const { data: notifications } = api.notification.unreadCount.useQuery();
  const { inboxCount } = useSidebarActionCounts();
  const { data: workspaceList } = api.workspace.list.useQuery();
  const workspaces = workspaceList ?? [];

  // Only one of the user's workspaces is a valid filter; anything else in the
  // URL (a stale or hand-typed id) falls back to every workspace. Until the
  // list loads, the URL's id is used as it is: the tabs never show unfiltered
  // rows first, and an id the user cannot see filters to nothing on the
  // server, since every tab reads only the user's own items.
  const requestedWorkspace = searchParams.get("workspace");
  const workspaceId = workspaceList
    ? (workspaceList.find((workspace) => workspace.id === requestedWorkspace)?.id ?? null)
    : requestedWorkspace;

  function setWorkspace(next: string | null) {
    const params = new URLSearchParams(searchParams.toString());
    // An open peek may be outside the workspace picked.
    params.delete("peek");
    if (!next || next === "all") params.delete("workspace");
    else params.set("workspace", next);
    const qs = params.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname);
  }

  function setTab(next: string | null) {
    const params = new URLSearchParams(searchParams.toString());
    const value = parseTab(next);
    // An open peek belongs to the tab it was opened from.
    params.delete("peek");
    if (value === "notifications") params.delete("tab");
    else params.set("tab", value);
    const qs = params.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname);
  }

  return (
    <div className="activity-layout w-full">
      {/* Page Header */}
      <div className="mb-4 w-full">
        <div className="flex items-center gap-2">
          <Title order={2} size="h3" className="text-text-primary">
            Inbox
          </Title>
          <DocsHelpLink pathname="/inbox" />
          {/* One workspace has nothing to filter. */}
          {workspaces.length > 1 && (
            <Select
              size="xs"
              aria-label="Workspace"
              className="ml-auto"
              value={workspaceId ?? "all"}
              onChange={setWorkspace}
              data={[
                { value: "all", label: "All workspaces" },
                ...workspaces.map((workspace) => ({
                  value: workspace.id,
                  label: workspace.name,
                })),
              ]}
              allowDeselect={false}
              searchable={workspaces.length > 8}
              w={200}
            />
          )}
        </div>
        <Text size="sm" c="dimmed" mt={4}>
          {SUBTITLES[tab]}
        </Text>
      </div>

      <Tabs value={tab} onChange={setTab} keepMounted={false}>
        <Tabs.List mb="md">
          <Tabs.Tab
            value="notifications"
            leftSection={<IconBell size={16} />}
            rightSection={<TabCount count={notifications} />}
          >
            Notifications
          </Tabs.Tab>
          <Tabs.Tab
            value="waiting"
            leftSection={<IconHourglass size={16} />}
            rightSection={<TabCount count={waiting} />}
          >
            Waiting on me
          </Tabs.Tab>
          <Tabs.Tab
            value="delegated"
            leftSection={<IconRobot size={16} />}
            rightSection={<TabCount count={delegated} />}
          >
            Delegated
          </Tabs.Tab>
          <Tabs.Tab
            value="actions"
            leftSection={<IconListCheck size={16} />}
            rightSection={<TabCount count={inboxCount} />}
          >
            Actions
          </Tabs.Tab>
        </Tabs.List>

        <Tabs.Panel value="notifications">
          <NotificationsTab workspaceId={workspaceId} />
        </Tabs.Panel>
        <Tabs.Panel value="waiting">
          <WaitingOnMeTab workspaceId={workspaceId} />
        </Tabs.Panel>
        <Tabs.Panel value="delegated">
          <DelegatedTab workspaceId={workspaceId} />
        </Tabs.Panel>
        <Tabs.Panel value="actions">
          <Actions viewName="inbox" workspaceId={workspaceId} showWorkspace />
        </Tabs.Panel>
      </Tabs>
    </div>
  );
}
