'use client';

import { useCallback } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { Switch, Text, Tooltip } from '@mantine/core';
import { api } from '~/trpc/react';

const PARAM = 'machine';
const INCLUDE = 'include';

/**
 * The Metrics page's machine-filed switch, kept in the URL like `?members=`.
 * On (the default, so no param) leaves out tickets an integration filed;
 * `?machine=include` turns it off and gives the raw numbers. Any component
 * on the page can read it, so every query sends the same value.
 */
export function useMachineFiledFilter(): [boolean, (exclude: boolean) => void] {
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();

  const exclude = searchParams.get(PARAM) !== INCLUDE;

  const setExclude = useCallback(
    (next: boolean) => {
      const params = new URLSearchParams(searchParams.toString());
      if (next) params.delete(PARAM);
      else params.set(PARAM, INCLUDE);
      const query = params.toString();
      router.replace(query ? `${pathname}?${query}` : pathname, {
        scroll: false,
      });
    },
    [searchParams, router, pathname],
  );

  return [exclude, setExclude];
}

export function MachineFiledSwitch() {
  const [exclude, setExclude] = useMachineFiledFilter();
  return (
    <Tooltip
      label="Machine-filed tickets are the ones an integration created from an alert or an error report. They are filed by Errol."
      multiline
      w={280}
      withArrow
    >
      <div>
        <Switch
          size="sm"
          label="Leave out machine-filed tickets"
          checked={exclude}
          onChange={(e) => setExclude(e.currentTarget.checked)}
        />
      </div>
    </Tooltip>
  );
}

/** One line that says how many tickets the switch leaves out (or lets in). */
export function MachineFiledNote({
  workspaceId,
  memberIds,
}: {
  workspaceId: string | null;
  memberIds: string[];
}) {
  const [exclude] = useMachineFiledFilter();
  const { data } = api.sprintAnalytics.getMachineFiledSummary.useQuery(
    {
      workspaceId: workspaceId ?? '',
      memberIds: memberIds.length > 0 ? memberIds : undefined,
    },
    { enabled: !!workspaceId },
  );
  if (!data) return null;

  const tickets = `${data.tickets} machine-filed ${data.tickets === 1 ? 'ticket' : 'tickets'}`;
  const window = `the last ${data.weeks} weeks`;
  const detail = `${data.created} created, ${data.completed} completed`;

  let line: string;
  if (data.tickets === 0) {
    line = `No machine-filed tickets were created or completed in ${window}.`;
  } else if (exclude) {
    line = `Left out: ${tickets} from ${window} (${detail}).`;
  } else {
    line = `Included: ${tickets} from ${window} (${detail}). Turn the switch on to leave them out.`;
  }

  return (
    <Text size="xs" className="text-text-muted" data-testid="machine-filed-note">
      {line}
    </Text>
  );
}
