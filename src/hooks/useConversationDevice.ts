import { useQuery, useQueryClient } from "@tanstack/react-query";

import { localAgentStatusQuery } from "~/hooks/useChatBrain";
import { deviceKeyOfConversation } from "~/lib/chat/localConversation";
import { getLocalAgentBridge } from "~/lib/localAgent";
import { useAgentModal } from "~/providers/AgentModalProvider";
import { api } from "~/trpc/react";

/**
 * Where the open conversation goes on (ADR-0091 §6).
 *
 * `anywhere`: no local agent has worked it. `here`: one on this device has, so
 * the CLI's session is here. `elsewhere`: another device has it, and here it
 * can only be read. `unknown`: the shell has not answered yet.
 */
export type ConversationPlace = "anywhere" | "here" | "elsewhere" | "unknown";

export function useConversationDevice(): {
  place: ConversationPlace;
  /** The name of the device that has the conversation, when its key still exists. */
  deviceName: string | null;
} {
  const { conversationId, messages } = useAgentModal();
  const queryClient = useQueryClient();
  const { data: assistant } = api.assistant.getMine.useQuery();

  // Another device can go on with a conversation that is open here, so this
  // asks again when the person comes back to the window.
  const hasDevices = (assistant?.externalAgent.keys.length ?? 0) > 0;
  const { data: stored } = api.aiInteraction.getConversationDevice.useQuery(
    { conversationId },
    {
      enabled: hasDevices && conversationId !== "" && messages.some((message) => message.type === "human"),
      staleTime: 0,
      refetchOnWindowFocus: true,
    },
  );
  const deviceKeyId = deviceKeyOfConversation(messages) ?? stored?.deviceKeyId ?? undefined;

  const { data: isHere } = useQuery({
    queryKey: ["local-agent", "holds", conversationId, deviceKeyId],
    queryFn: async () => {
      const bridge = getLocalAgentBridge();
      if (!bridge) return false;
      // The session is proof. The key is too: the CLI may have dropped the
      // session, and this device then starts a new one for the conversation.
      if (await bridge.holdsConversation(conversationId).catch(() => false)) return true;
      const status = await queryClient.fetchQuery(localAgentStatusQuery);
      return status?.keyId === deviceKeyId;
    },
    enabled: deviceKeyId !== undefined,
    retry: false,
  });

  const deviceName = assistant?.externalAgent.keys.find((key) => key.id === deviceKeyId)?.name ?? null;

  if (deviceKeyId === undefined) return { place: "anywhere", deviceName: null };
  if (isHere === undefined) return { place: "unknown", deviceName };
  return { place: isHere ? "here" : "elsewhere", deviceName };
}
