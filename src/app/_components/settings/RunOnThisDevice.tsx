'use client';

import { Alert, Button, Group, Text } from '@mantine/core';
import { IconAlertCircle } from '@tabler/icons-react';
import { useCallback, useEffect, useState } from 'react';
import { api } from '~/trpc/react';
import { getLocalAgentBridge, setUpThisDevice, type LocalAgentStatus } from '~/lib/localAgent';

interface RunOnThisDeviceProps {
  assistantId: string;
  assistantName: string;
}

/**
 * "Run on this Mac" (ADR-0091): lets the desktop app work this Assistant's
 * queued runs on the owner's own CLI. Renders nothing outside the desktop
 * shell, and nothing in a shell build that has no local agent.
 *
 * It names no CLI: the name comes from the shell's driver. The runner key goes
 * from `assistant.createRunnerKey` straight to the shell's keychain and is
 * never put in React state.
 */
export function RunOnThisDevice({ assistantId, assistantName }: RunOnThisDeviceProps) {
  const utils = api.useUtils();
  const [status, setStatus] = useState<LocalAgentStatus | null>(null);
  const [isSettingUp, setIsSettingUp] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const { mutateAsync: createRunnerKey } = api.assistant.createRunnerKey.useMutation();
  const { mutateAsync: revokeRunnerKey } = api.assistant.revokeRunnerKey.useMutation();

  useEffect(() => {
    const bridge = getLocalAgentBridge();
    if (!bridge) return;
    let cancelled = false;
    bridge
      .status()
      .then((next) => {
        if (!cancelled) setStatus(next);
      })
      // A shell build from before the local agent: show nothing.
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const handleSetUp = useCallback(async () => {
    const bridge = getLocalAgentBridge();
    if (!bridge) return;
    setIsSettingUp(true);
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
      setIsSettingUp(false);
      void utils.assistant.getMine.invalidate();
    }
  }, [assistantId, createRunnerKey, revokeRunnerKey, utils]);

  if (!status) return null;

  return (
    <div data-testid="assistant-run-on-this-device">
      <Group justify="space-between" align="center" wrap="nowrap">
        <div>
          <Text size="sm" fw={500} className="text-text-primary">
            This Mac
          </Text>
          <Text size="xs" c="dimmed">
            {status.hasKey
              ? `${status.deviceName} works ${assistantName}'s runs with your own ${status.driver.displayName} while this app is open.`
              : `Let this app work ${assistantName}'s runs with your own ${status.driver.displayName}, on ${status.deviceName}.`}
          </Text>
        </div>
        {!status.hasKey && (
          <Button
            size="xs"
            variant="light"
            loading={isSettingUp}
            onClick={() => void handleSetUp()}
            data-testid="assistant-run-on-this-device-button"
          >
            Run on this Mac
          </Button>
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
