import { describe, expect, it, vi } from 'vitest';
import { IPC_CHANNELS, providerProfileConnectionCreateGuidance } from '@sprint-coder/contracts';
import { IpcRouter, TaskMailbox } from './ipc';
import { localProviderTestConnection } from './provider-connection-test-fixture';
import {
  ProviderEndpointConsentChallenges,
  ProviderEndpointPolicy,
} from './provider-endpoint-policy';
import { secureLogger } from './secure-logger';

const electron = vi.hoisted(() => ({
  handle: vi.fn(),
  showMessageBox: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { getPath: () => 'synthetic-home' },
  dialog: { showMessageBox: electron.showMessageBox },
  ipcMain: { handle: electron.handle },
}));

describe('Provider profile creation after the local confirmation dialog', () => {
  it('distinguishes expiry from cancellation without writing, then creates once after fresh confirmation', async () => {
    electron.handle.mockReset();
    electron.showMessageBox.mockReset();
    let now = 0;
    electron.showMessageBox
      .mockImplementationOnce(async () => {
        now += 121_000;
        return { response: 1 };
      })
      .mockResolvedValueOnce({ response: 0 })
      .mockResolvedValueOnce({ response: 1 });
    const lookup = vi.fn(async () => []);
    const challenges = new ProviderEndpointConsentChallenges(
      new ProviderEndpointPolicy(lookup),
      () => now,
    );
    const connection = localProviderTestConnection();
    const createProfile = vi.fn(() => connection);
    const verify = vi.fn(async () => connection);
    const executeOperation = vi.fn(
      (
        _principal: string,
        _task: string,
        _kind: string,
        _operation: string,
        _hash: string,
        action: () => typeof connection,
      ) => action(),
    );
    const router = Object.create(IpcRouter.prototype) as IpcRouter;
    Object.assign(router, {
      window: { webContents: { id: 7, once: vi.fn() } },
      trustedRendererOrigin: 'app://bundle',
      mailbox: new TaskMailbox(),
      updateInstallMutationGate: {
        run: (action: () => Promise<unknown>) => action(),
        assertAccepting: vi.fn(),
      },
      providerEndpointChallenges: challenges,
      providerProfiles: {
        get: () => ({
          id: 'localai',
          baseUrl: 'http://127.0.0.1:8080/v1',
          baseUrlConfigurable: true,
        }),
      },
      providerConnections: { createProfile },
      providerVerification: { verify },
      persistence: {
        getOperationResult: () => ({ found: false }),
        executeOperation,
      },
    });
    router.register();
    const entry = electron.handle.mock.calls.find(
      ([channel]) => channel === IPC_CHANNELS.providersCreateProfileConnection,
    );
    expect(entry).toBeDefined();
    const handler = entry?.[1] as (event: unknown, request: unknown) => Promise<unknown>;
    const frame = {
      url: 'app://bundle/index.html',
      get top() {
        return this;
      },
    };
    const event = { sender: { id: 7 }, senderFrame: frame };
    const add = (id: string) =>
      handler(event, {
        requestId: id,
        operationId: id,
        payload: { profileId: 'localai', displayName: 'Fixture model' },
      });
    const logError = vi.spyOn(secureLogger, 'error').mockImplementation(() => undefined);
    try {
      await expect(add('expired-request')).resolves.toEqual({
        ok: false,
        requestId: 'expired-request',
        error: {
          code: 'PROVIDER_CONSENT_EXPIRED',
          retryable: false,
          userMessage: providerProfileConnectionCreateGuidance.PROVIDER_CONSENT_EXPIRED,
        },
      });
      expect(executeOperation).not.toHaveBeenCalled();
      expect(createProfile).not.toHaveBeenCalled();
      expect(verify).not.toHaveBeenCalled();

      await expect(add('canceled-request')).resolves.toMatchObject({
        ok: false,
        requestId: 'canceled-request',
        error: { code: 'USER_CANCELED' },
      });
      expect(executeOperation).not.toHaveBeenCalled();
      expect(createProfile).not.toHaveBeenCalled();
      expect(verify).not.toHaveBeenCalled();

      await expect(add('fresh-request')).resolves.toMatchObject({
        ok: true,
        requestId: 'fresh-request',
        value: { id: connection.id },
      });
      expect(electron.showMessageBox).toHaveBeenCalledTimes(3);
      expect(executeOperation).toHaveBeenCalledOnce();
      expect(createProfile).toHaveBeenCalledOnce();
      expect(verify).toHaveBeenCalledOnce();
      expect(lookup).not.toHaveBeenCalled();
    } finally {
      logError.mockRestore();
    }
  });
});
