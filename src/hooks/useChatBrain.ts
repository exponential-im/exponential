import { useCallback } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import {
  chooseBrain,
  deviceBrain,
  HOSTED_BRAIN,
  type BrainAssistant,
  type ChatBrain,
  type DeviceBrain,
} from "~/lib/chat/chatBrain";
import { getLocalAgentBridge, type LocalAgentStatus } from "~/lib/localAgent";

/** What this device's shell says about its local agent. Null where there is none. */
export const LOCAL_AGENT_STATUS_KEY = ["local-agent", "status"] as const;

export const localAgentStatusQuery = {
  queryKey: LOCAL_AGENT_STATUS_KEY,
  queryFn: async (): Promise<LocalAgentStatus | null> => {
    // A shell build from before the local agent has no such command.
    return (await getLocalAgentBridge()?.status().catch(() => null)) ?? null;
  },
  staleTime: 60_000,
  retry: false,
};

function isOnMyMachine(assistant: BrainAssistant | null | undefined): boolean {
  return assistant?.externalAgent.executor === "LOCAL_CLI";
}

/**
 * Which brain answers this Assistant on this device, for the header to show and
 * for the composer to send to.
 *
 * `brain` is null until it is known, so a header never names the wrong one.
 * `resolveBrain` waits for it; it takes the Assistant, because a message can be
 * sent before this hook has it. `forgetBrain` is for after a local turn failed:
 * the owner may have signed out of the CLI since.
 *
 * Wiki chat does not follow the Assistant's "Runs on" setting: its owner picks
 * the brain. `resolveDeviceBrain` is for that, and is null when the CLI here
 * cannot answer.
 */
export function useChatBrain(assistant: BrainAssistant | null | undefined): {
  brain: ChatBrain | null;
  resolveBrain: (assistant: BrainAssistant | null) => Promise<ChatBrain>;
  resolveDeviceBrain: (assistant: BrainAssistant | null) => Promise<DeviceBrain | null>;
  forgetBrain: () => void;
} {
  const queryClient = useQueryClient();
  // Only an Assistant on "My machine" needs the shell: asking it starts the CLI.
  const runsLocally = isOnMyMachine(assistant);
  // The owner signs in to the CLI in Terminal, then comes back to this window.
  const { data: status } = useQuery({ ...localAgentStatusQuery, enabled: runsLocally, refetchOnWindowFocus: true });

  const resolveBrain = useCallback(
    async (asked: BrainAssistant | null) =>
      isOnMyMachine(asked) ? chooseBrain(asked, await queryClient.fetchQuery(localAgentStatusQuery)) : HOSTED_BRAIN,
    [queryClient],
  );
  const resolveDeviceBrain = useCallback(
    async (asked: BrainAssistant | null) =>
      asked ? deviceBrain(asked, await queryClient.fetchQuery(localAgentStatusQuery)) : null,
    [queryClient],
  );
  const forgetBrain = useCallback(
    () => void queryClient.invalidateQueries({ queryKey: LOCAL_AGENT_STATUS_KEY }),
    [queryClient],
  );

  const isKnown = assistant !== undefined && (!runsLocally || status !== undefined);
  return { brain: isKnown ? chooseBrain(assistant, status) : null, resolveBrain, resolveDeviceBrain, forgetBrain };
}

/** The CLI on this device, for the picker to offer. Asks the shell only while `enabled`. */
export function useDeviceBrain(assistant: BrainAssistant | null | undefined, enabled: boolean): DeviceBrain | null {
  const isSetUp = (assistant?.externalAgent.keys.length ?? 0) > 0;
  const { data: status } = useQuery({
    ...localAgentStatusQuery,
    enabled: enabled && isSetUp,
    refetchOnWindowFocus: true,
  });
  return enabled ? deviceBrain(assistant, status) : null;
}
