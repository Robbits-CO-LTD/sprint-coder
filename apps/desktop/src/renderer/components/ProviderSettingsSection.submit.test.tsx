// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { providerProfileConnectionCreateGuidance } from '@sprint-coder/contracts';
import { LOCAL_PROVIDER_PROFILES } from '../../main/bundled-provider-profiles';
import { localProviderTestConnection } from '../../main/provider-connection-test-fixture';
import { ProviderSettingsSection } from './ProviderSettingsSection';

const draft = {
  profileId: 'localai',
  displayName: 'Local fixture',
  baseUrl: 'http://127.0.0.1:49199/v1',
};
const connection = { ...localProviderTestConnection(), displayName: draft.displayName };
const createProfileConnection = vi.fn();
const profiles = LOCAL_PROVIDER_PROFILES.filter(({ id }) => id === draft.profileId);
let cleanup: (() => Promise<void>) | undefined;

afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  createProfileConnection.mockReset();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, 'sprintCoder');
});

async function openForm() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.defineProperty(window, 'sprintCoder', {
    configurable: true,
    value: {
      providers: {
        listConnections: vi.fn().mockResolvedValue([]),
        listProfiles: vi.fn().mockResolvedValue(profiles),
        createProfileConnection,
      },
    },
  });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  cleanup = async () => {
    await act(async () => root.unmount());
    container.remove();
  };
  const field = <T extends HTMLElement>(name: string): T => {
    const control = container.querySelector<T>(`[data-testid="settings-provider-${name}"]`);
    if (!control) throw new Error(`Provider form control missing: ${name}`);
    return control;
  };
  await act(async () => root.render(<ProviderSettingsSection active />));
  await act(async () => field<HTMLButtonElement>('add-toggle').click());
  await act(async () => {
    const select = field<HTMLSelectElement>('kind');
    select.value = 'profile:localai';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const setInputValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  const fill = async () => {
    await act(async () => {
      for (const [key, value] of [
        ['name', draft.displayName],
        ['base-url', draft.baseUrl],
      ] as const) {
        const input = field<HTMLInputElement>(key);
        setInputValue.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
    });
  };
  await fill();
  return {
    submit: field<HTMLButtonElement>('submit'),
    name: field<HTMLInputElement>('name'),
    baseUrl: field<HTMLInputElement>('base-url'),
    fill,
    alert: () => container.querySelector('[role="alert"]')?.textContent,
  };
}

it('submits once when the same button is clicked twice before the disabled state renders', async () => {
  let resolvePending!: (value: typeof connection) => void;
  const pending = new Promise<typeof connection>((resolve) => {
    resolvePending = resolve;
  });
  createProfileConnection.mockReturnValueOnce(pending).mockResolvedValue(connection);
  const { submit, fill } = await openForm();
  await act(async () => {
    submit.click();
    submit.click();
  });
  expect(createProfileConnection).toHaveBeenCalledExactlyOnceWith(draft);
  expect(submit.disabled).toBe(true);
  await act(async () => submit.click());
  expect(createProfileConnection).toHaveBeenCalledOnce();

  await act(async () => resolvePending(connection));
  await fill();
  await act(async () => submit.click());
  expect(createProfileConnection).toHaveBeenCalledTimes(2);
});

it.each([
  {
    code: 'PROVIDER_CONSENT_EXPIRED',
    text: providerProfileConnectionCreateGuidance.PROVIDER_CONSENT_EXPIRED,
  },
  { code: 'USER_CANCELED', text: providerProfileConnectionCreateGuidance.USER_CANCELED },
] as const)('preserves the input and allows explicit retry after $code', async ({ text }) => {
  createProfileConnection.mockRejectedValueOnce(new Error(text)).mockResolvedValue(connection);
  const form = await openForm();
  await act(async () => {
    form.submit.click();
    form.submit.click();
  });
  expect(createProfileConnection).toHaveBeenCalledOnce();
  expect(form.alert()).toBe(text);
  expect(form.name.value).toBe(draft.displayName);
  expect(form.baseUrl.value).toBe(draft.baseUrl);
  expect(form.submit.disabled).toBe(false);

  await act(async () => form.submit.click());
  expect(createProfileConnection).toHaveBeenCalledTimes(2);
  expect(createProfileConnection).toHaveBeenLastCalledWith(draft);
});

it('allows explicit retry after an unexpected create error', async () => {
  createProfileConnection
    .mockRejectedValueOnce(new Error('synthetic provider error'))
    .mockResolvedValue(connection);
  const form = await openForm();
  await act(async () => form.submit.click());
  expect(form.alert()).toBeTruthy();
  expect(form.submit.disabled).toBe(false);
  await act(async () => form.submit.click());
  expect(createProfileConnection).toHaveBeenCalledTimes(2);
  expect(createProfileConnection).toHaveBeenLastCalledWith(draft);
});
