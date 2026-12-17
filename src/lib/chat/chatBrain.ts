import type { LocalAgentStatus } from '../localAgent';

/**
 * Which brain answers the person's Assistant: this app's hosted agents, or the
 * CLI on this device (ADR-0091).
 */
export type ChatBrain = HostedBrain | DeviceBrain;

export interface HostedBrain {
  kind: 'hosted';
  /**
   * The owner chose this device, and it cannot answer: why, in words for them.
   * Not set in a browser, where the hosted agent always answers.
   */
  insteadOfDevice?: string;
}

export interface DeviceBrain {
  kind: 'local';
  /** The driver's own words: this app names no CLI. */
  name: string;
  deviceName: string;
  /** The runner key this device holds for the Assistant. */
  keyId: string;
  /** The model the owner named, or null for the CLI's own choice. */
  model: string | null;
}

/** The parts of `assistant.getMine` that decide. */
export interface BrainAssistant {
  externalAgent: {
    executor: string;
    localModel: string | null;
    keys: { id: string }[];
  };
}

export const HOSTED_BRAIN: ChatBrain = { kind: 'hosted' };

/**
 * The CLI on this device, when it can answer this person: the driver is ready
 * here, and the runner key this device holds is one of their Assistant's. The
 * last one matters when another person signs in on the same Mac: their chat
 * must not run on the first person's plan.
 *
 * `status` is null in a browser and in a shell build without the local agent.
 */
export function deviceBrain(
  assistant: BrainAssistant | null | undefined,
  status: LocalAgentStatus | null | undefined,
): DeviceBrain | null {
  if (!assistant || status?.driver.state !== 'ready' || !status.keyId) return null;
  const { keyId } = status;
  if (!assistant.externalAgent.keys.some((key) => key.id === keyId)) return null;
  return {
    kind: 'local',
    name: status.driver.displayName,
    deviceName: status.deviceName,
    keyId,
    model: assistant.externalAgent.localModel,
  };
}

/** The Assistant answers on this device only when its owner set it to "My machine". */
export function chooseBrain(
  assistant: BrainAssistant | null | undefined,
  status: LocalAgentStatus | null | undefined,
): ChatBrain {
  if (assistant?.externalAgent.executor !== 'LOCAL_CLI') return HOSTED_BRAIN;
  const onDevice = deviceBrain(assistant, status);
  if (onDevice) return onDevice;
  return status ? { kind: 'hosted', insteadOfDevice: whyNotThisDevice(status) } : HOSTED_BRAIN;
}

/** Why the CLI on this device does not answer, and what the owner can do. */
function whyNotThisDevice({ driver, hasKey, keyRefused }: LocalAgentStatus): string {
  const hosted = "so Exponential's hosted agent answers.";
  if (driver.state === 'not_installed') {
    return `${driver.displayName} is not installed on this Mac, ${hosted} Get it from Settings → AI assistant.`;
  }
  if (driver.state === 'signed_out') {
    // The hint marks a command with backticks, for Settings.
    return `${driver.displayName} is signed out on this Mac, ${hosted} ${driver.signInHint.replaceAll('`', '')}`;
  }
  if (keyRefused) {
    return `macOS did not let this app read its key, ${hosted} Click Try again in Settings → AI assistant.`;
  }
  if (!hasKey) {
    return `This Mac is not set up for your Assistant, ${hosted} Click Run on this Mac in Settings → AI assistant.`;
  }
  return `The key on this Mac is not one of your Assistant's keys, ${hosted} Set this Mac up again in Settings → AI assistant.`;
}

/** Who answers, by name: "<CLI> on <device>", or "Hosted". */
export function brainLabel(brain: ChatBrain): string {
  return brain.kind === 'local' ? `${brain.name} on ${brain.deviceName}` : 'Hosted';
}
