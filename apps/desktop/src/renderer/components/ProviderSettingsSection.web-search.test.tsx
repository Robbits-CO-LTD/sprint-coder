// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { localProviderTestConnection } from '../../main/provider-connection-test-fixture';
import { ProviderSettingsSection } from './ProviderSettingsSection';

const local = { ...localProviderTestConnection(), computeLocation: 'local' };
const endpoint = 'https://search.example/api';
const save = vi.fn();
let root: Root;
let container: HTMLDivElement;
async function render(supported = true) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.defineProperty(window, 'sprintCoder', {
    configurable: true,
    value: {
      providers: {
        listConnections: async () => [
          local,
          { ...local, id: 'cloud', computeLocation: 'cloud' },
          { ...local, id: 'official', runtimeKind: 'official_api' },
        ],
        ...(supported ? { setWebSearchEndpoint: save } : {}),
      },
    },
  });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<ProviderSettingsSection active />));
  await act(async () =>
    container
      .querySelector<HTMLButtonElement>('[data-testid="settings-connection-expand-localai:test"]')!
      .click(),
  );
}
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  save.mockReset();
  Reflect.deleteProperty(window, 'sprintCoder');
  vi.unstubAllGlobals();
});
const input = () => container.querySelector<HTMLInputElement>('input[type=url]')!;
async function fill(value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input(), value);
    input().dispatchEvent(new Event('input', { bubbles: true }));
  });
}
it('only offers the local compatible connection and saves once with Enter', async () => {
  let finish!: (value: unknown) => void;
  save.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  await render();
  expect(container.querySelectorAll('input[type=url]')).toHaveLength(1);
  expect(input().labels?.[0]?.textContent).toContain('公開 HTTPS URL');
  expect(input().value).toBe('');
  const clear = container.querySelector<HTMLButtonElement>('[aria-label$="のWeb検索を無効化"]')!;
  expect(clear.disabled).toBe(true);
  await fill(endpoint);
  await act(async () => {
    input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  expect(save).toHaveBeenCalledExactlyOnceWith({
    connectionId: local.id,
    webSearchEndpointUrl: endpoint,
  });
  expect(input().disabled).toBe(true);
  expect(clear.disabled).toBe(true);
  await act(async () => finish({ ...local, webSearchEndpointUrl: endpoint }));
  expect(input().value).toBe(endpoint);
  expect(clear.disabled).toBe(false);
  expect(container.textContent).toContain('Web検索先を保存しました');
  save.mockResolvedValue({ ...local, webSearchEndpointUrl: null });
  await act(async () => clear.click());
  expect(save).toHaveBeenLastCalledWith({ connectionId: local.id, webSearchEndpointUrl: null });
  expect(input().value).toBe('');
  expect(container.textContent).toContain('Web検索を無効にしました');
});
it('keeps invalid input for correction and treats an empty save as disable', async () => {
  save
    .mockRejectedValueOnce(new Error('private'))
    .mockResolvedValue({ ...local, webSearchEndpointUrl: null });
  await render();
  const submit = container.querySelector<HTMLButtonElement>('[aria-label$="のWeb検索先を保存"]')!;
  await fill('http://invalid.example');
  await act(async () => submit.click());
  expect(container.querySelector('[role=alert]')?.textContent).toContain('公開 HTTPS URL');
  expect(input().value).toBe('http://invalid.example');
  expect(input().disabled).toBe(false);
  await fill('');
  await act(async () => submit.click());
  expect(save).toHaveBeenLastCalledWith({ connectionId: local.id, webSearchEndpointUrl: null });
  expect(container.querySelector('[role=alert]')).toBeNull();
});
it('hides endpoint controls on older preloads', async () => {
  await render(false);
  expect(input()).toBeNull();
});
