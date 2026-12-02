'use client';

import { useMemo } from 'react';
import { useParams, useSearchParams } from 'next/navigation';
import { Group, Loader } from '@mantine/core';
import { IconLock } from '@tabler/icons-react';

import { useWorkspace } from '~/providers/WorkspaceProvider';
import { TimePageContent } from '~/app/_components/time/TimePageContent';
import { EmptyState } from '~/app/_components/ui';
import { parseWorkspaceTimeRangeParams } from '~/lib/time/workspaceTimeRange';

/**
 * `/w/[workspaceSlug]/time/[person]` — one person's `/time`, read by an owner
 * or admin of the workspace, narrowed to this workspace and read-only.
 * `person` is a user id or a Person page handle, as on `/people/<person>`.
 * `?from=yyyy-MM-dd&to=yyyy-MM-dd` opens the Week tab on that range (the
 * overview passes the range it was showing). Every read is guarded by the
 * `timeEntry.member*` procedures (owner or admin role).
 */
export default function WorkspaceTimePersonPage() {
  const { person } = useParams<{ person: string }>();
  const searchParams = useSearchParams();
  const { workspace, workspaceSlug, userRole, isLoading } = useWorkspace();
  const from = searchParams.get('from');
  const to = searchParams.get('to');
  const initialRange = useMemo(() => parseWorkspaceTimeRangeParams(from, to), [from, to]);

  if (isLoading || !workspace || !workspaceSlug) {
    return (
      <Group justify="center" p="xl">
        <Loader size="sm" />
      </Group>
    );
  }

  if (userRole !== 'owner' && userRole !== 'admin') {
    return (
      <div className="p-4">
        <EmptyState
          icon={IconLock}
          title="Team time is for owners and admins"
          message="Ask an owner or admin of this workspace if you need to see someone's time. Your own time is on the Time page."
        />
      </div>
    );
  }

  return (
    <main className="flex h-full flex-col text-text-primary">
      <TimePageContent
        // A new person is a new page: no tab, range or split carried over.
        key={person}
        subject={{
          workspaceId: workspace.id,
          workspaceSlug,
          workspaceName: workspace.name,
          person,
        }}
        initialRange={initialRange}
      />
    </main>
  );
}
