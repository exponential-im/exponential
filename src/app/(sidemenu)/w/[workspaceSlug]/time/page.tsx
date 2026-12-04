'use client';

import { WorkspaceTimeOverview } from '~/app/_components/time/WorkspaceTimeOverview';

/**
 * `/w/[workspaceSlug]/time` — Workspace Time: the team's logged time, for the
 * workspace's owners and admins. The nav entry is shown to them only; the
 * data is guarded by `timeEntry.workspaceReport` (owner or admin role).
 */
export default function WorkspaceTimePage() {
  return (
    <div className="flex h-full flex-col overflow-y-auto text-text-primary">
      <WorkspaceTimeOverview />
    </div>
  );
}
