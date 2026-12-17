'use client';

import { Alert, Anchor, Button, Code, Group, Text } from '@mantine/core';
import { IconAlertCircle } from '@tabler/icons-react';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useState } from 'react';
import { LOCAL_AGENT_STATUS_KEY } from '~/hooks/useChatBrain';
import { api } from '~/trpc/react';
import { Pill } from '~/app/_components/ui';
import {
  getLocalAgentBridge,
  setUpThisDevice,
  stopOnThisDevice,
  type LocalAgentDriverState,
  type LocalAgentStatus,
} from '~/lib/localAgent';

interface RunOnThisDeviceProps {
  assistantId: string;
  assistantName: string;
}

const STATE_LABEL: Record<LocalAgentDriverState, string> = {
  not_installed: 'Not installed',
  signed_out: 'Signed out',
  ready: 'Ready',
};

/**
 * "Run on this Mac" (ADR-0091): lets the desktop app work this Assistant's
 * queued runs on the owner's own CLI. Renders nothing outside the desktop
 * shell, and nothing in a shell build that has no local agent.
 *
 * It names no CLI: the name, the install link and the sign-in hint come from
 * the shell's driver. The runner key goes from `assistant.createRunnerKey`
 * straight to the shell's keychain and is never put in React state.
 */
export function RunOnThisDevice({ assistantId, assistantName }: RunOnThisDeviceProps) {
  const utils = api.useUtils();
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<LocalAgentStatus | null>(null);
  const [isWorking, setIsWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const { mutateAsync: createRunnerKey } = api.assistant.createRunnerKey.useMutation();
  const { mutateAsync: revokeRunnerKey } = api.assistant.revokeRunnerKey.useMutation();

  useEffect(() => {
    const bridge = getLocalAgentBridge();
    if (!bridge) return;
    let cancelled = false;
    const read = () => {
      bridge
        .status()
        .then((next) => {
          if (!cancelled) setStatus(next);
        })
        // A shell build from before the local agent: show nothing.
        .catch(() => undefined);
    };
    read();
    // The owner installs the CLI or signs in to it in Terminal, then comes
    // back to this window. Read the state again so the row is true.
    window.addEventListener('focus', read);
    return () => {
      cancelled = true;
      window.removeEventListener('focus', read);
    };
  }, []);

  const handleSetUp = useCallback(async () => {
    const bridge = getLocalAgentBridge();
    if (!bridge) return;
    setIsWorking(true);
    setError(null);
    try {
      const next = await setUpThisDevice({
        bridge,
        createKey: (name) => createRunnerKey({ id: assistantId, name }),
        revokeKey: (keyId) => revokeRunnerKey({ id: assistantId, keyId }),
      });
      setStatus(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsWorking(false);
      void utils.assistant.getMine.invalidate();
    }
  }, [assistantId, createRunnerKey, revokeRunnerKey, utils]);

  const handleStop = useCallback(async () => {
    const bridge = getLocalAgentBridge();
    if (!bridge) return;
    setIsWorking(true);
    setError(null);
    try {
      const { status: next, revokeError } = await stopOnThisDevice({
        bridge,
        revokeKey: (keyId) => revokeRunnerKey({ id: assistantId, keyId }),
      });
      setStatus(next);
      if (revokeError) {
        setError(
          `This Mac no longer holds the key, but the key could not be revoked: ${revokeError}. Revoke it in the list of runner keys.`,
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsWorking(false);
      void utils.assistant.getMine.invalidate();
    }
  }, [assistantId, revokeRunnerKey, utils]);

  // The chat reads the same state to choose which brain answers.
  useEffect(() => {
    if (status) queryClient.setQueryData(LOCAL_AGENT_STATUS_KEY, status);
  }, [queryClient, status]);

  const handleRetry = useCallback(async () => {
    const bridge = getLocalAgentBridge();
    if (!bridge) return;
    setIsWorking(true);
    setError(null);
    try {
      await bridge.retryKey();
      const next = await bridge.status();
      setStatus(next);
      if (next.keyRefused) setError('macOS still does not let this app read its key.');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsWorking(false);
    }
  }, []);

  if (!status) return null;

  const { driver, deviceName, hasKey, keyRefused } = status;
  const isReady = driver.state === 'ready';

  return (
    <div data-testid="assistant-run-on-this-device">
      <Group justify="space-between" align="center" wrap="nowrap">
        <div className="min-w-0">
          <Text size="sm" fw={500} className="text-text-primary">
            This Mac
          </Text>
          <Text size="xs" c="dimmed">
            {describe({ hasKey, keyRefused, isReady, deviceName, assistantName, cliName: driver.displayName })}
          </Text>
        </div>
        {hasKey ? (
          <Button
            size="xs"
            variant="default"
            className="shrink-0"
            loading={isWorking}
            onClick={() => void handleStop()}
            data-testid="assistant-stop-on-this-device-button"
          >
            Stop running on this Mac
          </Button>
        ) : keyRefused ? (
          <Button
            size="xs"
            variant="light"
            className="shrink-0"
            loading={isWorking}
            onClick={() => void handleRetry()}
            data-testid="assistant-retry-key-button"
          >
            Try again
          </Button>
        ) : (
          <Button
            size="xs"
            variant="light"
            className="shrink-0"
            loading={isWorking}
            disabled={!isReady}
            onClick={() => void handleSetUp()}
            data-testid="assistant-run-on-this-device-button"
          >
            Run on this Mac
          </Button>
        )}
      </Group>

      <Group gap="xs" mt="xs" align="center" data-testid="assistant-local-agent-driver-state">
        <Text size="xs" className="text-text-secondary">
          {driver.displayName}
        </Text>
        <Pill tone={isReady ? 'brand' : 'warning'} size="xs">
          {STATE_LABEL[driver.state]}
        </Pill>
        {driver.state === 'ready' && driver.version && (
          <Text size="xs" c="dimmed">
            Version {driver.version}
          </Text>
        )}
        {driver.state === 'signed_out' && (
          <Text size="xs" c="dimmed">
            <Hint text={driver.signInHint} />
          </Text>
        )}
        {driver.state === 'not_installed' && driver.installUrl.startsWith('https://') && (
          <Anchor size="xs" href={driver.installUrl} target="_blank" rel="noreferrer">
            Get {driver.displayName}
          </Anchor>
        )}
      </Group>

      {error && (
        <Alert icon={<IconAlertCircle size={16} />} color="red" variant="light" mt="xs">
          {error}
        </Alert>
      )}
    </div>
  );
}

function describe(input: {
  hasKey: boolean;
  keyRefused: boolean;
  isReady: boolean;
  deviceName: string;
  assistantName: string;
  cliName: string;
}): string {
  const { hasKey, keyRefused, isReady, deviceName, assistantName, cliName } = input;
  if (keyRefused) {
    return `macOS did not let this app read its key in the Keychain, so ${assistantName}'s runs wait. Try again, and choose Always Allow when macOS asks.`;
  }
  if (!hasKey) {
    return `Let this app work ${assistantName}'s runs with your own ${cliName}, on ${deviceName}.`;
  }
  if (!isReady) {
    return `${deviceName} is set up for ${assistantName}'s runs, but it cannot work them until ${cliName} is ready.`;
  }
  return `${deviceName} works ${assistantName}'s runs with your own ${cliName} while this app is open.`;
}

/** A driver's hint, with the parts it put in backticks shown as code. */
function Hint({ text }: { text: string }) {
  return (
    <>
      {text.split('`').map((part, index) =>
        index % 2 === 1 ? <Code key={index}>{part}</Code> : <span key={index}>{part}</span>,
      )}
    </>
  );
}
