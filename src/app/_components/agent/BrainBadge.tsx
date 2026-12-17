'use client';

import { Tooltip } from '@mantine/core';
import { IconAlertTriangle, IconCloud, IconDeviceLaptop, IconEye } from '@tabler/icons-react';
import { Pill } from '~/app/_components/ui';
import { brainLabel, type ChatBrain } from '~/lib/chat/chatBrain';
import { localModelLabel } from '~/lib/localModels';

interface BrainBadgeProps {
  /** Who answers the next message. Null until it is known: then nothing shows. */
  brain: ChatBrain | null;
  /** The conversation is on another device, so nobody answers here. */
  isReadOnly: boolean;
  /** A narrow header: only the first words, the rest is in the tooltip. */
  isCompact?: boolean;
}

/**
 * Who answers in this chat: the owner's own CLI on this Mac, or the hosted
 * agent. It warns when the owner chose this Mac and the hosted agent has to
 * answer instead.
 */
export function BrainBadge({ brain, isReadOnly, isCompact = false }: BrainBadgeProps) {
  if (!isReadOnly && !brain) return null;
  const { label, detail, tooltip, tone, Icon } = describe(brain, isReadOnly);

  return (
    <Tooltip label={tooltip} multiline maw={300} position="bottom" withArrow>
      {/* The tooltip needs an element it can hold on to, and Pill takes no ref. */}
      <span className="inline-flex shrink-0">
        <Pill tone={tone} size="xs" icon={<Icon size={11} />} data-testid="chat-brain">
          {label}{' '}
          {/* A typed model name can be long: the badge keeps its first part. */}
          {detail && !isCompact && <span className="max-w-[110px] truncate">· {detail}</span>}
        </Pill>
      </span>
    </Tooltip>
  );
}

function describe(brain: ChatBrain | null, isReadOnly: boolean) {
  if (isReadOnly || !brain) {
    return {
      label: 'Read-only',
      detail: null,
      tooltip: 'This conversation is on another device.',
      tone: 'neutral' as const,
      Icon: IconEye,
    };
  }
  if (brain.kind === 'local') {
    const model = brain.model ? `the model ${brain.model}` : 'its default model';
    return {
      label: 'On this Mac',
      detail: brain.model ? localModelLabel(brain.model) : null,
      tooltip: `${brainLabel(brain)} answers, with ${model}.`,
      tone: 'brand' as const,
      Icon: IconDeviceLaptop,
    };
  }
  if (brain.insteadOfDevice) {
    return {
      label: 'Hosted',
      detail: 'Mac unavailable',
      tooltip: brain.insteadOfDevice,
      tone: 'warning' as const,
      Icon: IconAlertTriangle,
    };
  }
  return {
    label: 'Hosted',
    detail: null,
    tooltip: "Exponential's hosted agent answers.",
    tone: 'neutral' as const,
    Icon: IconCloud,
  };
}
