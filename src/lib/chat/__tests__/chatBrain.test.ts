import { describe, expect, it } from 'vitest';

import type { LocalAgentStatus } from '../../localAgent';
import { brainLabel, chooseBrain, deviceBrain, type BrainAssistant } from '../chatBrain';

const STATUS: LocalAgentStatus = {
  driver: {
    state: 'ready',
    version: '1.2.3',
    displayName: 'Fake CLI',
    installUrl: 'https://example.test/install',
    signInHint: 'Run `fake` in Terminal.',
  },
  hasKey: true,
  keyId: 'key_1',
  deviceName: 'Test Mac',
};

const assistant = (overrides: Partial<BrainAssistant['externalAgent']> = {}): BrainAssistant => ({
  externalAgent: { executor: 'LOCAL_CLI', localModel: null, keys: [{ id: 'key_0' }, { id: 'key_1' }], ...overrides },
});

describe('chooseBrain', () => {
  it('is this device when the Assistant runs here, and the label uses the driver’s own name', () => {
    const brain = chooseBrain(assistant({ localModel: 'sonnet' }), STATUS);

    expect(brain).toEqual({
      kind: 'local',
      name: 'Fake CLI',
      deviceName: 'Test Mac',
      keyId: 'key_1',
      model: 'sonnet',
    });
    expect(brainLabel(brain)).toBe('Fake CLI on Test Mac');
  });

  it.each([
    ['the person has no Assistant', null, STATUS],
    ['the Assistant is hosted', assistant({ executor: 'MASTRA' }), STATUS],
    ['this is a browser, or a shell without the local agent', assistant(), null],
    ['the CLI is signed out', assistant(), { ...STATUS, driver: { ...STATUS.driver, state: 'signed_out' as const } }],
    ['this device holds no key', assistant(), { ...STATUS, hasKey: false, keyId: null }],
    ['this device works for another person’s Assistant', assistant({ keys: [{ id: 'key_0' }] }), STATUS],
  ])('is hosted when %s', (_why, who, status) => {
    const brain = chooseBrain(who, status);

    expect(brain).toEqual({ kind: 'hosted' });
    expect(brainLabel(brain)).toBe('Hosted');
  });
});

describe('deviceBrain', () => {
  it('can answer wiki chat also while the Assistant itself is hosted', () => {
    expect(deviceBrain(assistant({ executor: 'MASTRA' }), STATUS)).toMatchObject({ kind: 'local', keyId: 'key_1' });
  });

  it.each([
    ['the person has no Assistant', null, STATUS],
    ['the CLI is signed out', assistant(), { ...STATUS, driver: { ...STATUS.driver, state: 'signed_out' as const } }],
    ['this device works for another person’s Assistant', assistant({ keys: [{ id: 'key_0' }] }), STATUS],
  ])('is null when %s', (_why, who, status) => {
    expect(deviceBrain(who, status)).toBeNull();
  });
});
