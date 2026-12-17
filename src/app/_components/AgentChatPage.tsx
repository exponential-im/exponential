'use client';

import { useState, useEffect, useCallback, useMemo } from 'react';
import { ChatSidebar } from './agent/ChatSidebar';
import ManyChat from './ManyChat';
import { useAgentModal } from '~/providers/AgentModalProvider';
import { api } from '~/trpc/react';
import { useWorkspace } from '~/providers/WorkspaceProvider';
import { useAiCapabilities } from '~/providers/AiCapabilitiesProvider';
import { useChatBrain } from '~/hooks/useChatBrain';
import { useConversationDevice } from '~/hooks/useConversationDevice';
import { brainLabel, HOSTED_BRAIN } from '~/lib/chat/chatBrain';
import { messagesFromHistory } from '~/lib/chat/localConversation';
import { AiNotConfiguredNote } from '~/app/_components/ai/AiNotConfiguredNote';
import { Avatar, Menu } from '@mantine/core';
import { IconChevronDown } from '@tabler/icons-react';

// Agent header component with dropdown selector
function AgentHeader({
  activeAgentName,
  isSpecialist,
  onSelectAgent,
  onSelectDefault,
}: {
  activeAgentName: string;
  /** A specialist is picked: those are always hosted. */
  isSpecialist: boolean;
  onSelectAgent: (name: string) => void;
  onSelectDefault: () => void;
}) {
  const { data: agents } = api.mastra.getMastraAgents.useQuery();
  const { data: customAssistant } = api.assistant.getMine.useQuery();
  const { brain: assistantBrain } = useChatBrain(customAssistant);
  const brain = isSpecialist ? HOSTED_BRAIN : assistantBrain;
  const isElsewhere = useConversationDevice().place === 'elsewhere';

  const getInitials = (name: string) => name.split(' ').map(n => n[0]).join('').toUpperCase();

  return (
    <div className="flex-shrink-0 border-b border-border-primary bg-background-primary px-4 py-3">
      <Menu shadow="md" width={220}>
        <Menu.Target>
          <button className="flex items-center gap-3 px-3 py-2 rounded-lg hover:bg-surface-hover transition-colors">
            <Avatar size="sm" radius="xl" className="ring-2 ring-blue-500">
              {activeAgentName === customAssistant?.name && customAssistant.emoji
                ? customAssistant.emoji
                : getInitials(activeAgentName)}
            </Avatar>
            <div className="flex flex-col items-start">
              <span className="text-sm font-medium text-text-primary">
                {activeAgentName}
              </span>
              <span className="text-xs text-text-muted">
                Active agent
                {isElsewhere ? (
                  <span data-testid="agent-chat-brain"> · Read-only</span>
                ) : (
                  brain && <span data-testid="agent-chat-brain"> · {brainLabel(brain)}</span>
                )}
              </span>
            </div>
            <IconChevronDown size={16} className="text-text-muted ml-2" />
          </button>
        </Menu.Target>

        <Menu.Dropdown>
          {customAssistant && (
            <>
              <Menu.Label>Your Assistant</Menu.Label>
              <Menu.Item
                onClick={onSelectDefault}
                leftSection={
                  <Avatar size="xs" radius="xl">
                    {customAssistant.emoji ?? getInitials(customAssistant.name)}
                  </Avatar>
                }
                className={activeAgentName === customAssistant.name ? 'bg-surface-secondary' : ''}
              >
                {customAssistant.name}
              </Menu.Item>
              <Menu.Divider />
            </>
          )}
          <Menu.Label>Specialist Agents</Menu.Label>
          {agents?.map((agent) => (
            <Menu.Item
              key={agent.id}
              onClick={() => onSelectAgent(agent.name)}
              leftSection={
                <Avatar size="xs" radius="xl">
                  {getInitials(agent.name)}
                </Avatar>
              }
              className={activeAgentName.toLowerCase() === agent.name.toLowerCase() ? 'bg-surface-secondary' : ''}
            >
              @{agent.name}
            </Menu.Item>
          ))}
        </Menu.Dropdown>
      </Menu>
    </div>
  );
}

interface AgentChatPageProps {
  scopeToWorkspace?: boolean;
}

/** The Assistant's full-page chat, or how to turn the Assistant on when this install has none. */
export function AgentChatPage(props: AgentChatPageProps = {}) {
  const { assistant } = useAiCapabilities();
  if (!assistant) {
    return (
      <div className="mx-auto max-w-xl p-6">
        <AiNotConfiguredNote requirement="assistant" feature="The Assistant" />
      </div>
    );
  }
  return <AgentChat {...props} />;
}

function AgentChat({ scopeToWorkspace = false }: AgentChatPageProps) {
  const [defaultAgent, setDefaultAgent] = useState<{ id: string; name: string } | null>(null);
  const [loadingConversationId, setLoadingConversationId] = useState<string | null>(null);
  const { conversationId, loadConversation, clearChat, messages, isOpen: isDrawerOpen } = useAgentModal();
  const { workspaceId } = useWorkspace();
  const sidebarWorkspaceId = scopeToWorkspace ? (workspaceId ?? undefined) : undefined;

  // Fetch the user's custom assistant to use as the default agent name
  const { data: customAssistant } = api.assistant.getMine.useQuery();

  // Fetch agents list to resolve name→id for dropdown selection
  const { data: agents } = api.mastra.getMastraAgents.useQuery(undefined, {
    staleTime: 10 * 60 * 1000,
  });

  // Determine active agent: dropdown selection takes priority, then last AI message, then defaults
  const activeAgentName = useMemo(() => {
    if (defaultAgent) return defaultAgent.name;
    const lastAiMessage = [...messages].reverse().find(
      m => m.type === 'ai' && m.agentName && m.agentName !== 'System Error'
    );
    return lastAiMessage?.agentName ?? customAssistant?.name ?? 'Zoe';
  }, [defaultAgent, messages, customAssistant?.name]);

  // Query for conversation history when we want to load a specific conversation
  const { data: conversationHistory, isLoading: isLoadingHistory } = api.aiInteraction.getConversationHistory.useQuery(
    { conversationId: loadingConversationId! },
    {
      enabled: !!loadingConversationId,
      refetchOnWindowFocus: false,
      // Not from the cache: the conversation may have gone on since it was read.
      gcTime: 0,
    }
  );

  // Effect to load conversation when history is fetched
  useEffect(() => {
    if (conversationHistory && loadingConversationId) {
      loadConversation(loadingConversationId, messagesFromHistory(conversationHistory));
      setLoadingConversationId(null);
    }
  }, [conversationHistory, loadingConversationId, loadConversation]);

  const handleSelectConversation = useCallback((convId: string) => {
    if (convId === conversationId) return;
    setLoadingConversationId(convId);
  }, [conversationId]);

  const handleSelectAgent = useCallback((agentName: string) => {
    const agent = agents?.find(a => a.name.toLowerCase() === agentName.toLowerCase());
    if (agent) {
      setDefaultAgent({ id: agent.id, name: agent.name });
    }
  }, [agents]);

  // Select the custom assistant (clear dropdown selection so it routes through default path)
  const handleSelectDefault = useCallback(() => {
    setDefaultAgent(null);
  }, []);

  const handleNewChat = useCallback(() => {
    clearChat();
    setDefaultAgent(null);
  }, [clearChat]);

  const outerClassName = scopeToWorkspace
    ? 'flex h-[calc(100dvh-98px)]'
    : '-m-4 lg:-m-8 flex h-screen';

  return (
    <div className={outerClassName}>
      <ChatSidebar
        onSelectConversation={handleSelectConversation}
        onSelectAgent={handleSelectAgent}
        onSelectDefault={handleSelectDefault}
        onNewChat={handleNewChat}
        activeConversationId={conversationId}
        activeAgentName={activeAgentName}
        workspaceId={sidebarWorkspaceId}
      />
      <div className="flex-1 flex flex-col relative">
        {/* Agent Selector Header */}
        <AgentHeader
          activeAgentName={activeAgentName}
          isSpecialist={!!defaultAgent}
          onSelectAgent={handleSelectAgent}
          onSelectDefault={handleSelectDefault}
        />

        {isLoadingHistory && (
          <div className="absolute inset-0 bg-background-primary/50 flex items-center justify-center z-10">
            <div className="text-text-muted">Loading conversation...</div>
          </div>
        )}
        <ManyChat defaultAgentId={defaultAgent?.id} isHidden={isDrawerOpen} />
      </div>
    </div>
  );
}
