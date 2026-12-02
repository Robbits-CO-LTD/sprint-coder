// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { DiagnosticsGroup, LegacyBody } from './SettingsDialog';
import { useAppStore } from '../store/appStore';

afterEach(() => {
  vi.unstubAllGlobals();
  useAppStore.setState({
    selectedTaskId: null,
    runtimeStatus: null,
    latestFailedTurnIdByTask: {},
    turnByTask: {},
    loadingMessages: false,
  });
});

it.each([
  {
    taskId: 'other-task',
    turnId: 'other-turn',
    diagnosticId: null,
    latestFailedTurnId: 'provider-turn',
    query: { turnId: 'provider-turn' },
  },
  {
    taskId: 'task-1',
    turnId: 'older-native-turn',
    diagnosticId: 'old-record',
    latestFailedTurnId: 'provider-turn',
    query: { turnId: 'provider-turn' },
  },
  {
    taskId: 'task-1',
    turnId: 'provider-turn',
    diagnosticId: 'exact-record',
    latestFailedTurnId: 'provider-turn',
    query: { turnId: 'provider-turn', diagnosticId: 'exact-record' },
  },
  {
    taskId: 'task-1',
    turnId: 'stale-native-turn-with-no-foreground-failure',
    diagnosticId: 'stale-record',
    latestFailedTurnId: null,
    query: { workerOnly: true },
  },
  {
    taskId: 'task-1',
    turnId: 'active-native-turn',
    diagnosticId: 'active-native-record',
    latestFailedTurnId: 'previous-failed-turn',
    active: true,
    query: { turnId: 'active-native-turn', diagnosticId: 'active-native-record' },
  },
])(
  'copies the current Task failure with native status $taskId/$turnId',
  async ({ taskId, turnId, diagnosticId, latestFailedTurnId, active, query }) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const writeText = vi.fn().mockResolvedValue(undefined);
    const getFailureDiagnostic = vi.fn().mockResolvedValue('sanitized diagnostic fixture');
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    Object.defineProperty(window, 'sprintCoder', {
      configurable: true,
      value: { runtime: { getFailureDiagnostic } },
    });
    useAppStore.setState({
      selectedTaskId: 'task-1',
      latestFailedTurnIdByTask: { 'task-1': latestFailedTurnId },
      turnByTask: active
        ? {
            'task-1': {
              turnId,
              stage: 'executing',
              runtimeStarting: false,
              reachedStageIndex: 2,
              status: 'running',
              startedAt: 0,
              streamingMessageId: null,
              streamingContent: '',
            },
          }
        : {},
      runtimeStatus: {
        kind: 'codex',
        state: 'failed',
        taskId,
        turnId,
        diagnosticId,
        errorCode: null,
        userMessage: null,
      },
    });
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () => root.render(<DiagnosticsGroup />));
      const button = container.querySelector('button')!;
      expect(button.textContent).toBe(
        'workerOnly' in query ? 'Team の失敗診断をコピー' : '最新の失敗診断をコピー',
      );
      await act(async () => button.click());
      expect(getFailureDiagnostic).toHaveBeenCalledExactlyOnceWith({ taskId: 'task-1', ...query });
      expect(writeText).toHaveBeenCalledExactlyOnceWith('sanitized diagnostic fixture');
    } finally {
      await act(async () => root.unmount());
      Reflect.deleteProperty(window, 'sprintCoder');
    }
  },
);

it.each([false, true])(
  'drops a pending copy after switching Tasks (returned: %s)',
  async (back) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    let resolveDiagnostic!: (text: string) => void;
    const diagnostic = new Promise<string>((resolve) => {
      resolveDiagnostic = resolve;
    });
    const getFailureDiagnostic = vi.fn().mockReturnValue(diagnostic);
    const writeText = vi.fn();
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    Object.defineProperty(window, 'sprintCoder', {
      configurable: true,
      value: { runtime: { getFailureDiagnostic } },
    });
    useAppStore.setState({
      selectedTaskId: 'task-1',
      latestFailedTurnIdByTask: { 'task-1': 'provider-turn' },
    });
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () => root.render(<DiagnosticsGroup />));
      await act(async () => container.querySelector('button')!.click());
      expect(getFailureDiagnostic).toHaveBeenCalledExactlyOnceWith({
        taskId: 'task-1',
        turnId: 'provider-turn',
      });
      await act(async () => {
        useAppStore.setState({ selectedTaskId: 'task-2' });
        if (back) useAppStore.setState({ selectedTaskId: 'task-1' });
        resolveDiagnostic('sanitized diagnostic fixture');
      });
      expect(writeText).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      Reflect.deleteProperty(window, 'sprintCoder');
    }
  },
);

it('does not fall back to a task-wide record while selection is unknown', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const getFailureDiagnostic = vi.fn();
  Object.defineProperty(window, 'sprintCoder', {
    configurable: true,
    value: { runtime: { getFailureDiagnostic } },
  });
  useAppStore.setState({
    selectedTaskId: 'task-1',
    latestFailedTurnIdByTask: {},
    runtimeStatus: {
      kind: 'codex',
      state: 'failed',
      taskId: 'task-1',
      turnId: 'stale-native-turn',
      diagnosticId: 'stale-native-record',
      errorCode: null,
      userMessage: null,
    },
  });
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => root.render(<DiagnosticsGroup />));
    const button = container.querySelector('button')!;
    expect(button.disabled).toBe(true);
    await act(async () => button.click());
    expect(getFailureDiagnostic).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    Reflect.deleteProperty(window, 'sprintCoder');
  }
});

it('allows copying again after the selection changes away and back during a copy', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let finishCopy!: () => void;
  const copy = new Promise<void>((resolve) => {
    finishCopy = resolve;
  });
  vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn(() => copy) } });
  Object.defineProperty(window, 'sprintCoder', {
    configurable: true,
    value: {
      runtime: { getFailureDiagnostic: vi.fn().mockResolvedValue('safe diagnostic') },
    },
  });
  useAppStore.setState({
    selectedTaskId: 'task-1',
    runtimeStatus: null,
    latestFailedTurnIdByTask: { 'task-1': 'provider-turn' },
  });
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => root.render(<DiagnosticsGroup />));
    const button = container.querySelector('button')!;
    await act(async () => button.click());
    expect(button.disabled).toBe(true);
    await act(async () => useAppStore.setState({ selectedTaskId: 'task-2' }));
    await act(async () => useAppStore.setState({ selectedTaskId: 'task-1' }));
    await act(async () => finishCopy());
    expect(button.disabled).toBe(false);
  } finally {
    await act(async () => root.unmount());
    Reflect.deleteProperty(window, 'sprintCoder');
  }
});

it('shows verified Grok CLI identity and clears it when detection metadata is unavailable', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const previousRuntime = useAppStore.getState().runtime;
  useAppStore.setState({
    runtime: {
      ...previousRuntime,
      kind: 'grok',
      grokReadiness: 'ready',
      grokAvailable: true,
      grokCli: {
        source: 'user-local',
        executable: 'C:\\Tools\\grok.exe',
        version: '1.0.46',
        compatibility: 'verified',
        capabilities: [],
      },
    },
  });
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => root.render(<LegacyBody open={false} supported onClose={() => {}} />));
    const identity = container.querySelector('[data-testid="settings-grok-cli-identity"]');
    expect(identity).not.toBeNull();
    expect(identity?.textContent).toContain('C:\\Tools\\grok.exe');
    expect(identity?.textContent).toContain('1.0.46');
    expect(
      container.querySelector('[data-testid="settings-cli-compatibility-warning"]'),
    ).toBeNull();
    await act(async () =>
      useAppStore.setState({ runtime: { ...useAppStore.getState().runtime, grokCli: null } }),
    );
    expect(container.querySelector('[data-testid="settings-grok-cli-identity"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    useAppStore.setState({ runtime: previousRuntime });
  }
});
