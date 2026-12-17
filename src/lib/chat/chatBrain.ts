import type { LocalAgentStatus } from '../localAgent';

/**
 * Which brain answers the person's Assistant: this app's hosted agents, or the
 * CLI on this device (ADR-0091).
 */
export type ChatBrain = { kind: 'hosted' } | DeviceBrain;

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
  return deviceBrain(assistant, status) ?? HOSTED_BRAIN;
}

/** What the chat's header says: "<CLI> on <device>", or "Hosted". */
export function brainLabel(brain: ChatBrain): string {
  return brain.kind === 'local' ? `${brain.name} on ${brain.deviceName}` : 'Hosted';
}
