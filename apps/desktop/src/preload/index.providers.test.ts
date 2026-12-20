// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  IPC_CHANNELS,
  providerProfileConnectionCreateGuidance,
  type SprintCoderApi,
} from '@sprint-coder/contracts';
import { LOCAL_PROVIDER_PROFILES } from '../main/bundled-provider-profiles';

const bridge = vi.hoisted(() => ({
  expose: vi.fn(),
  invoke: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
  send: vi.fn(),
}));
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: bridge.expose },
  ipcRenderer: bridge,
}));
await import('./index');
const api: SprintCoderApi = bridge.expose.mock.calls[0]![1];

beforeEach(() => {
  bridge.invoke.mockReset();
});

describe('external local Provider bridge after Managed Local retirement', () => {
  it('does not expose an installation or runtime API', () => {
    expect(api).not.toHaveProperty('localAI');
  });

  it('still lists LocalAI, Ollama, and LM Studio profiles over the Provider IPC', async () => {
    bridge.invoke.mockImplementation(async (_channel: string, envelope: { requestId: string }) => ({
      ok: true,
      requestId: envelope.requestId,
      value: LOCAL_PROVIDER_PROFILES,
    }));
    const profiles = await api.providers.listProfiles();
    expect(profiles.map(({ id }) => id).sort()).toEqual(['lm-studio', 'localai', 'ollama']);
    expect(profiles.every(({ computeLocation }) => computeLocation === 'local')).toBe(true);
    expect(bridge.invoke).toHaveBeenCalledWith(
      IPC_CHANNELS.providersListProfiles,
      expect.objectContaining({
        payload: {},
        requestId: expect.any(String),
        operationId: expect.any(String),
      }),
    );
    expect(typeof api.providers.createProfileConnection).toBe('function');
  });
});

it('preserves the validated Skill error as plain data across the isolated renderer bridge', async () => {
  const error = {
    code: 'OPERATION_CONFLICT',
    userMessage: '書き出し先に同名のフォルダーがあります。',
    retryable: false,
  };
  bridge.invoke.mockImplementation(async (_channel: string, envelope: { requestId: string }) => ({
    ok: false,
    requestId: envelope.requestId,
    error,
  }));
  await expect(api.skills.list()).rejects.toStrictEqual(error);
});

it('validates preview conditions and rejects responses that include draft data', async () => {
  const identity = { taskId: 'task', connectionId: 'local', modelId: 'model', generation: 4 };
  const input = {
    ...identity,
    text: 'draft',
    skills: [],
    attachmentIds: [],
    contextLimit: null,
    desiredOutput: 0,
    outputLimit: null,
    separateReservation: null,
  };
  const estimate = api.contextPreview!.estimate;
  await expect(estimate({ ...input, outputLimit: -1 })).rejects.toBeDefined();
  expect(bridge.invoke).not.toHaveBeenCalled();
  bridge.invoke.mockImplementation(async (_channel: string, envelope: { requestId: string }) => ({
    requestId: envelope.requestId,
    ok: true,
    value: { ...identity, status: 'unavailable', text: input.text },
  }));
  await expect(estimate(input)).rejects.toBeDefined();
  bridge.invoke.mockImplementationOnce(
    async (_channel: string, envelope: { requestId: string }) => ({
      requestId: envelope.requestId,
      ok: true,
      value: { ...identity, generation: 3, status: 'unavailable' },
    }),
  );
  await expect(estimate(input)).rejects.toThrow('Mismatched context preview');
  expect(bridge.invoke).toHaveBeenCalledWith(
    IPC_CHANNELS.contextPreview,
    expect.objectContaining({ taskId: identity.taskId, payload: input }),
  );
});

it('delivers the fixed consent-expired text only for the correlated add response', async () => {
  const input = { profileId: 'localai', displayName: 'Local fixture' };
  const message = providerProfileConnectionCreateGuidance.PROVIDER_CONSENT_EXPIRED;
  const error = { code: 'PROVIDER_CONSENT_EXPIRED', userMessage: message, retryable: false };
  bridge.invoke.mockImplementation(
    async (_channel: string, { requestId }: { requestId: string }) => ({
      requestId,
      ok: false,
      error,
    }),
  );
  await expect(api.providers.createProfileConnection(input)).rejects.toThrow(message);
  expect(bridge.invoke).toHaveBeenCalledTimes(1);
  expect(bridge.invoke.mock.calls[0]?.[0]).toBe(IPC_CHANNELS.providersCreateProfileConnection);

  bridge.invoke.mockResolvedValueOnce({ requestId: 'wrong', ok: false, error });
  await expect(api.providers.createProfileConnection(input)).rejects.toThrow(
    'IPC response correlation failed',
  );

  bridge.invoke.mockImplementationOnce(
    async (_channel: string, { requestId }: { requestId: string }) => ({
      requestId,
      ok: false,
      error: { ...error, userMessage: 'unexpected fixture' },
    }),
  );
  await expect(api.providers.createProfileConnection(input)).rejects.toMatchObject({
    name: 'ZodError',
  });
});
