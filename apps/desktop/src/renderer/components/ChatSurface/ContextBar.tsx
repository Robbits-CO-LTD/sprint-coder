import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { ContextPreviewInput, ContextPreviewResult } from '@sprint-coder/contracts';
import type { PreviewFields } from '../../store/appStore';
import { ShieldAlert } from '../icons';
import { measuredInput } from '../../store/context-input';
import { useAppStore } from '../../store/appStore';
import {
  accessDescription,
  accessEnforcement,
  commandSandboxDescription,
  NO_WORKSPACE_ACCESS,
} from '../../lib/access-labels';
import type { ContextUsage } from '../../types/sprint-coder';
import type { AccessPreset } from '../../types/sprint-coder';
import { ProjectPicker } from '../ProjectPicker';
import { FileEditorDialog } from '../FileEditorDialog';
import { taskHasEffectiveWorkspaceRoot } from '../../lib/effective-workspace-root';

const SOURCE_LABEL: Record<ContextUsage['fragments'][number]['source'], string> = {
  system: 'システム',
  history: '履歴',
  goal: '目標',
  compaction: '要約した会話',
  background: 'バックグラウンド',
  skill: 'Skill',
};

const WARNING_THRESHOLD_PCT = 80;

// ContextBar: Project / usage (§4.2). Access mode lives beside the Composer's plus button because
// it configures the next send; keeping it in this row made that action look like Project metadata.
export function ContextBar({
  taskId,
  target,
  ...preview
}: PreviewProps & {
  target?: ReturnType<typeof useLocalPreviewTarget>;
}) {
  const hasWorkspace = useAppStore((state) => taskHasEffectiveWorkspaceRoot(taskId, state));
  return (
    <div className="context-bar">
      <ProjectPicker taskId={taskId} />
      <FileEditorDialog key={taskId} taskId={taskId} hasWorkspace={hasWorkspace} />
      <span className="ctx-spacer" />
      {target &&
        preview.previewAttachmentIds &&
        typeof window !== 'undefined' &&
        window.sprintCoder?.contextPreview?.estimate && (
          <PreviewChip key={`preview:${taskId}`} taskId={taskId} {...preview} {...target} />
        )}
      <ContextUsageChip taskId={taskId} />
    </div>
  );
}

type PreviewProps = {
  taskId: string;
  previewText?: string | null | undefined;
  previewAttachmentIds?: string[] | undefined;
  onPreviewFocusReturn?: (() => void) | undefined;
};
type Estimate = Extract<ContextPreviewResult, { status: 'estimated' }>;
const EMPTY_FIELDS: PreviewFields = {
  contextLimit: '',
  outputLimit: '',
  desiredOutput: '',
  separateReservation: '',
};
const FIELD_NAMES = {
  contextLimit: '稼働上限',
  desiredOutput: '希望回答枠',
  outputLimit: '出力上限',
  separateReservation: '別予約枠',
};
const MISSING = {
  template: 'サーバーのテンプレート',
  workspaceRules: '作業フォルダーの指示',
  projectReferences: 'プロジェクト参照',
  images: '画像',
  skills: 'Skill',
  history: '圧縮後の履歴',
};
const PARTS = {
  text: '本文',
  history: '履歴',
  system: 'システム指示',
  project: 'プロジェクト',
  skills: 'Skill',
  tools: 'ツール定義',
  formatting: '形式',
};
const count = (n: number) => n.toLocaleString('ja-JP');

function conditions(fields: PreviewFields) {
  const values = {
    contextLimit: null,
    desiredOutput: null,
    outputLimit: null,
    separateReservation: null,
  } as Pick<ContextPreviewInput, keyof PreviewFields>;
  for (const key of Object.keys(FIELD_NAMES) as (keyof PreviewFields)[]) {
    const raw = fields[key];
    if (raw === '') continue;
    const value = Number(raw);
    const min = key === 'contextLimit' || key === 'outputLimit' ? 1 : 0;
    if (!/^[0-9]+$/u.test(raw) || !Number.isSafeInteger(value) || value < min)
      return { error: FIELD_NAMES[key] + 'は' + min + '以上の半角整数で入力してください', key };
    values[key] = value;
  }
  if (
    values.contextLimit !== null &&
    values.separateReservation !== null &&
    values.separateReservation > values.contextLimit
  )
    return { error: '別予約枠が稼働上限を超えています', key: 'separateReservation' };
  return { values };
}

// Read only Main's local registry. No catalog refresh, CLI detection or provider probe.
// Endpoint replacement creates a connection. Retire a changed revision conservatively too.
export function useLocalPreviewTarget(taskId: string) {
  const picker = useAppStore((s) => s.modelPicker);
  const selected = useAppStore((s) => s.selectedTaskId === taskId);
  const runtime = useAppStore((s) => s.runtime);
  const selection = selected && picker.taskId === taskId ? picker.selection : null;
  const { connectionId, requestedModel: modelId, requestedProvider: providerId } = selection ?? {};
  const [focus, setFocus] = useState(0);
  const lookup = useMemo(
    () => ({ picker, runtime, focus, connectionId, modelId, providerId }),
    [picker, runtime, focus, connectionId, modelId, providerId],
  );
  const [verified, setVerified] = useState<{
    lookup: typeof lookup;
    revision: string;
    name: string;
  }>();
  useEffect(() => {
    const providers = window.sprintCoder?.providers;
    if (
      !connectionId ||
      connectionId.startsWith('builtin:') ||
      !modelId ||
      !providerId ||
      !providers?.listConnections
    )
      return;
    let current = true;
    const refresh = () => setFocus((n) => n + 1);
    // The settings dialog can change global instructions without changing the model.
    const settingsClosed = (event: Event) => {
      if (
        event.target instanceof HTMLDialogElement &&
        event.target.classList.contains('settings-dialog')
      )
        refresh();
    };
    document.addEventListener('close', settingsClosed, true);
    window.addEventListener('focus', refresh);
    void (async () => {
      try {
        const connections = await providers.listConnections();
        if (!current) return;
        const revisions = new Map<string, string>();
        for (const c of connections) {
          if (c.enabled && c.runtimeKind === 'openai_compatible' && c.computeLocation === 'local') {
            revisions.set(c.id, JSON.stringify([c.providerId, c.createdAt, c.updatedAt]));
          }
        }
        useAppStore.getState().prunePreviewFields(revisions);
        const revision = revisions.get(connectionId);
        const target = connections.find(
          (c) => c.id === connectionId && c.providerId === providerId,
        );
        if (revision && target) setVerified({ lookup, revision, name: target.displayName });
      } catch {
        // Older or unavailable registry: do not inspect the draft.
      }
    })();
    return () => {
      current = false;
      window.removeEventListener('focus', refresh);
      document.removeEventListener('close', settingsClosed, true);
    };
  }, [lookup, connectionId, modelId, providerId]);
  if (!connectionId || !modelId || verified?.lookup !== lookup) return null;
  return { connectionId, modelId, revision: verified.revision, connectionName: verified.name };
}

let previewGeneration = 0;
function PreviewChip({
  taskId,
  previewText,
  previewAttachmentIds,
  onPreviewFocusReturn,
  connectionId,
  modelId,
  revision,
  connectionName,
}: PreviewProps & {
  connectionId: string;
  modelId: string;
  revision: string;
  connectionName: string;
}) {
  const entry = useAppStore((s) => s.previewFields.get(connectionId));
  const fields = (entry?.revision === revision && entry.models.get(modelId)) || EMPTY_FIELDS;
  const setFields = useAppStore((s) => s.setPreviewFields);
  // Uncommitted digits belong to this mounted field, never to the connection's session.
  const [composition, setComposition] = useState<{
    key: keyof PreviewFields;
    value: string;
  } | null>(null);
  const composing = composition !== null;
  const parsed = useMemo(() => conditions(fields), [fields]);
  const context = useAppStore(
    useShallow((s) => ({
      task: s.tasks.find((t) => t.id === taskId),
      projects: s.projects,
      workspace: s.workspaceByTask[taskId],
      permission: s.permissionByTask[taskId],
      tools: s.toolsDisabledTurnIdsByTask[taskId],
      team: s.teamByTask[taskId],
      history: s.messagesByTask[taskId],
      usage: s.contextUsageByTask[taskId],
      seq: s.lastSeqByTask[taskId],
      draft: s.draftRevisionByTask[taskId],
      skills: s.skillSelectionByTask[taskId],
      skillRevision: s.skillSelectionRevisionByTask[taskId],
      catalog: s.skillCatalogRevision,
      skillCatalog: s.skillCatalog,
      contextInput: s.contextInput,
      // Catalog invalidation also changes the tool set before any measurement exists.
      contextInputGeneration: s.contextInputGeneration,
      files: s.fileChangesByTask[taskId],
      turn: s.turnByTask[taskId],
      attachments: s.attachmentCapabilityByTask[taskId],
    })),
  );
  const request = useMemo(
    () => ({
      token: {},
      composing,
      taskId,
      connectionId,
      modelId,
      previewText,
      previewAttachmentIds,
      context,
      parsed,
    }),
    [taskId, connectionId, modelId, previewText, previewAttachmentIds, context, parsed, composing],
  );
  // Keep only the token with a response, never retain the previous draft or its history.
  const [reply, setReply] = useState<{ token: object; result: Estimate | null }>();
  useEffect(() => {
    const { previewText: text, previewAttachmentIds, parsed, context } = request;
    if (request.composing || !text?.trim() || !parsed.values || !previewAttachmentIds) return;
    const generation = ++previewGeneration;
    let current = true;
    const timer = window.setTimeout(() => {
      void (async () => {
        let result: Estimate | null = null;
        try {
          const response = await window.sprintCoder?.contextPreview?.estimate({
            taskId,
            connectionId,
            modelId,
            generation,
            text,
            skills: context.skills ?? [],
            attachmentIds: previewAttachmentIds,
            ...parsed.values,
          });
          if (
            response?.status === 'estimated' &&
            response.taskId === taskId &&
            response.connectionId === connectionId &&
            response.modelId === modelId &&
            response.generation === generation &&
            response.contextLimit === parsed.values.contextLimit &&
            response.outputLimit === parsed.values.outputLimit &&
            response.desiredOutput === parsed.values.desiredOutput &&
            response.separateReservation === parsed.values.separateReservation
          )
            result = response;
        } catch {
          // Draft and IPC errors may include private text. Never forward them to diagnostics.
        }
        if (current) setReply({ token: request.token, result });
      })();
    }, 220);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [request, taskId, connectionId, modelId]);
  const estimate = reply?.token === request.token ? reply.result : undefined;
  const warning = estimate?.inputExceeded
    ? '入力超過'
    : estimate?.insufficientContext || estimate?.insufficientOutputLimit
      ? '回答不足'
      : null;
  const status = composing
    ? '変換中'
    : parsed.error
      ? '指定を確認'
      : !previewText?.trim()
        ? '見積もり'
        : estimate === undefined
          ? '推定中'
          : !estimate
            ? '推定できません'
            : (warning ??
              (estimate.remaining === null ? '残量不明' : '残り' + count(estimate.remaining)));
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const panel = dialog.current;
    const button = trigger.current;
    return () => {
      const focused = document.activeElement;
      if (focused !== button && !panel?.contains(focused)) return;
      // Removal of a focused modal can restore the now-removed opener or leave focus on body.
      // Wait until it is gone; never pull focus away from another control or another task.
      queueMicrotask(() => {
        const active = document.activeElement;
        if (
          button?.isConnected ||
          useAppStore.getState().selectedTaskId !== taskId ||
          (active !== document.body && active?.isConnected)
        )
          return;
        onPreviewFocusReturn?.();
      });
    };
  }, [taskId, onPreviewFocusReturn]);
  function field(key: keyof PreviewFields) {
    const change = (value: string) =>
      setFields(connectionId, revision, modelId, { ...fields, [key]: value });
    return (
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBlock: 6 }}>
        <label
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flex: 1,
            minWidth: 0,
          }}
        >
          {FIELD_NAMES[key]}
          <input
            aria-label={FIELD_NAMES[key]}
            placeholder={key === 'contextLimit' || key === 'outputLimit' ? '不明' : '未指定'}
            inputMode="numeric"
            autoComplete="off"
            spellCheck={false}
            aria-invalid={parsed.key === key}
            value={composition?.key === key ? composition.value : fields[key]}
            style={{
              width: '50%',
              minWidth: 0,
              background: 'var(--bg-panel)',
              color: 'inherit',
              border: '1px solid var(--hairline-strong)',
              borderRadius: 'var(--r-xs)',
              padding: 4,
            }}
            onCompositionStart={(e) => setComposition({ key, value: e.currentTarget.value })}
            onCompositionEnd={(e) => {
              if (composition?.key !== key) return;
              setComposition(null);
              if (e.data !== '') change(e.currentTarget.value);
            }}
            onBlur={() => {
              if (composition?.key === key) setComposition(null);
            }}
            onChange={(e) => {
              const value = e.currentTarget.value;
              if (
                composition?.key === key ||
                (e.nativeEvent instanceof InputEvent && e.nativeEvent.isComposing)
              )
                setComposition({ key, value });
              else change(value);
            }}
          />
        </label>
        <button
          type="button"
          className="chip-btn"
          aria-label={FIELD_NAMES[key] + 'を解除'}
          disabled={!fields[key]}
          onClick={() => change('')}
        >
          解除
        </button>
      </div>
    );
  }
  return (
    <>
      <button
        type="button"
        className="ctx-chip chip-btn"
        aria-haspopup="dialog"
        aria-label={'送信前の見積もり ' + status}
        ref={trigger}
        onClick={() => dialog.current?.showModal()}
      >
        <span role="status" className={warning ? 'ctx-usage-warning' : undefined}>
          {estimate ? '推定' : '送信前'} {status}
        </span>
      </button>
      <dialog
        ref={dialog}
        onClose={() => setComposition(null)}
        role="dialog"
        aria-label="送信前の見積もり"
        style={{
          background: 'var(--bg-elevated)',
          color: 'var(--text-primary)',
          border: '1px solid var(--hairline)',
          borderRadius: 'var(--r-md)',
          width: 'min(360px, 90vw)',
          maxHeight: '85vh',
          overflow: 'auto',
          overflowWrap: 'anywhere',
          margin: 'auto',
          padding: 16,
          lineHeight: 1.6,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <strong>送信前の見積もり（トークン）</strong>
          <button type="button" className="chip-btn" onClick={() => dialog.current?.close()}>
            閉じる
          </button>
        </div>
        <p>
          {connectionName} / {modelId} · このセッションのみ。接続更新時に解除
        </p>
        {field('contextLimit')}
        {field('desiredOutput')}
        <details>
          <summary>詳細（見積もり専用）</summary>
          サーバー設定で確認した値だけを入力してください。送信内容や設定は変わりません。
          {field('outputLimit')}
          {field('separateReservation')}
          別予約枠には、入力にも稼働上限の差し引きにも含まれない分だけを指定してください。
        </details>
        <div role="status">
          {parsed.error ??
            (estimate ? (
              <EstimateReport result={estimate} />
            ) : previewText?.trim() ? (
              status
            ) : (
              '通常のメッセージを入力すると推定します'
            ))}
        </div>
      </dialog>
    </>
  );
}

function EstimateReport({ result: r }: { result: Estimate }) {
  const history = r.missing.includes('history');
  const reason = r.inputExceeded
    ? '入力超過'
    : r.insufficientContext
      ? '回答不足（残量）'
      : r.insufficientOutputLimit
        ? '回答不足（出力上限）'
        : null;
  return (
    <>
      <p>
        <strong>
          推定入力 {count(r.estimatedInput)} ·{' '}
          {r.remaining === null
            ? '残量不明'
            : r.remaining < 0
              ? count(-r.remaining) + '超過'
              : '残り' + count(r.remaining)}
        </strong>
      </p>
      {reason && (
        <p className="ctx-usage-warning">
          {reason}。
          {r.inputExceeded || r.insufficientContext
            ? '履歴、ツール、作業フォルダー、稼働上限を確認してください。'
            : '出力上限と希望回答枠を確認してください。'}
        </p>
      )}
      <div>
        {r.contextLimit === null
          ? '稼働上限不明'
          : '稼働上限 ' + count(r.contextLimit) + '（本人指定）'}
      </div>
      <div>
        {r.outputLimit === null
          ? '出力上限不明'
          : '出力上限 ' + count(r.outputLimit) + '（本人指定）'}
        {r.insufficientOutputLimit ? ' · 指定した出力上限では希望に届きません' : ''}
      </div>
      <div>
        {r.separateReservation === null
          ? '別予約枠未指定'
          : '別予約枠 ' + count(r.separateReservation) + '（本人指定）'}
      </div>
      {r.availableOutput !== null && <div>推定回答枠 最大{count(r.availableOutput)}</div>}
      {r.desiredOutput === null && <div>希望回答枠未指定のため回答不足の判定は保留</div>}
      {history && <div>履歴の圧縮が未確定のため、残り枠は未算出</div>}
      <p>
        {(Object.keys(PARTS) as (keyof typeof PARTS)[])
          .map(
            (key) =>
              PARTS[key] +
              ' ' +
              count(r.breakdown[key]) +
              (key === 'history' && history ? '（暫定）' : ''),
          )
          .join(' · ')}
      </p>
      <div>
        約3文字で1トークンとした概算です。
        {r.missing.some((k) => k !== 'history') &&
          '未確認で未計上の項目（' +
            r.missing
              .filter((k) => k !== 'history')
              .map((k) => MISSING[k])
              .join('、') +
            '）があります。'}
      </div>
    </>
  );
}

const PRESET_LABEL: Record<AccessPreset, string> = {
  ask: '確認する',
  auto: '自動モード',
  full: 'フルアクセス',
};

const PRESET_DESC: Record<AccessPreset, string> = {
  ask: '作業フォルダー内の読み取りも含め、許可ルールにない操作は実行前に確認します',
  auto: '作業フォルダー内のファイル操作と、サンドボックス内のコマンドを確認なしで進めます。サンドボックスの外での実行やデスクトップ操作は確認します',
  full: 'ほかのアプリの画面を読む、クリックする、入力する、アプリを開く操作も確認なしで行います',
};

const AUTO_DESC_LINUX =
  '作業フォルダー内のファイル操作を確認なしで進めます。許可されていないコマンドやデスクトップ操作は確認します';

export function PermissionChip({ taskId }: { taskId: string }) {
  const permission = useAppStore((state) => state.permissionByTask[taskId]) ?? {
    preset: 'ask' as const,
    policyEpoch: 0,
  };
  const setAccessPreset = useAppStore((state) => state.setAccessPreset);
  const pending = useAppStore((state) => state.permissionChangeByTask[taskId]) !== undefined;
  const commandSandbox = useAppStore((state) => state.commandSandbox);
  const hasWorkspace = useAppStore((state) => taskHasEffectiveWorkspaceRoot(taskId, state));
  const enforcement = accessEnforcement(hasWorkspace ? commandSandbox : null);
  const restrictionId = useId();
  const commandDescription = commandSandboxDescription(commandSandbox, permission.preset);
  const accessStatus = hasWorkspace ? commandDescription : NO_WORKSPACE_ACCESS;
  const restriction = enforcement === 'command-unavailable' && (
    <span id={restrictionId} className="composer-access-status" title={accessStatus}>
      {hasWorkspace ? commandDescription : 'コマンド不可（作業フォルダー未設定）'}
    </span>
  );
  const [open, setOpen] = useState(false);
  const [confirmingFull, setConfirmingFull] = useState(false);
  const [reviewingRules, setReviewingRules] = useState(false);
  const [rulesStatus, setRulesStatus] = useState('');
  const wrapRef = useRef<HTMLDivElement>(null);
  const supported =
    typeof window !== 'undefined' && typeof window.sprintCoder?.permissions?.set === 'function';
  // The desktop-control warning names the OS file manager; only macOS calls it something else.
  const fileManagerName =
    typeof window !== 'undefined' && window.sprintCoder?.windowControls?.platform === 'darwin'
      ? 'Finder'
      : 'エクスプローラー';

  useEffect(() => {
    if (!open) return;
    function handlePointerDown(event: MouseEvent) {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        setOpen(false);
        setConfirmingFull(false);
      }
    }
    document.addEventListener('mousedown', handlePointerDown);
    return () => document.removeEventListener('mousedown', handlePointerDown);
  }, [open]);

  function choose(preset: AccessPreset) {
    // Full access chosen again shows what it does too, and lets Main ask its confirmation again.
    if (preset === 'full') {
      setConfirmingFull(true);
      return;
    }
    setOpen(false);
    setConfirmingFull(false);
    void setAccessPreset(taskId, preset);
  }

  if (!supported) {
    return (
      <div className="composer-permission-wrap">
        <span className="composer-permission-chip" data-access-preset={permission.preset}>
          <ShieldAlert size={16} />
          {PRESET_LABEL[permission.preset]}
        </span>
        {restriction}
      </div>
    );
  }

  return (
    <div
      className="ctx-permission-wrap composer-permission-wrap"
      ref={wrapRef}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          setOpen(false);
          setConfirmingFull(false);
        }
      }}
    >
      <button
        data-testid="access-selector"
        type="button"
        className="composer-permission-chip"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-busy={pending}
        aria-describedby={restriction ? restrictionId : undefined}
        disabled={pending}
        onClick={() => {
          setOpen((value) => !value);
          setConfirmingFull(false);
        }}
        data-access-preset={permission.preset}
        data-access-enforcement={enforcement}
        title={
          pending
            ? `権限の変更を確認中です。変更前の権限: ${PRESET_LABEL[permission.preset]}`
            : accessDescription(permission.preset, commandSandbox, hasWorkspace)
        }
      >
        <ShieldAlert size={16} />
        {pending ? '確認待ち' : PRESET_LABEL[permission.preset]}
      </button>
      {restriction}
      {open && (
        <div className="runtime-menu permission-menu" role="menu" aria-label="Access mode選択">
          <span className="runtime-menu-desc">{accessStatus}</span>
          {confirmingFull ? (
            <div className="permission-confirm">
              <span className="runtime-menu-title">フルアクセスの影響</span>
              <span className="runtime-menu-desc">
                {hasWorkspace &&
                  '作業フォルダー内のファイルの読み書きは確認なしで行います。読み取った内容は、秘密情報を伏せる処理を経て接続先のAIに送ります。'}
                {enforcement === 'os-sandbox' &&
                  `${commandSandboxDescription(commandSandbox, 'full')}実行中のコマンドへの入力も確認なしで行います。`}
                ほかのアプリの画面を読み、クリックや入力を行い、アプリを開く操作も確認なしで行います。
                ファイル操作に適用する秘密情報の保護や禁止ルールは、開いている画面（端末、
                {fileManagerName}
                、パスワード管理アプリ、ログイン済みのブラウザーやメールなど）を操作する場合には適用されません。
                撮影した画面の画像は接続先のAIに送ります。画像の送信、保護された場所（.codex
                など）のファイル操作、GitHubへの投稿・プッシュも追加の確認なしで行います。
              </span>
              <button
                data-testid="access-full-confirm"
                type="button"
                className="permission-confirm-action"
                onClick={() => {
                  setOpen(false);
                  setConfirmingFull(false);
                  void setAccessPreset(taskId, 'full');
                }}
              >
                影響を理解してフルアクセスにする
              </button>
              <button
                type="button"
                className="permission-confirm-cancel"
                onClick={() => setConfirmingFull(false)}
              >
                戻る
              </button>
            </div>
          ) : (
            <>
              {(['ask', 'auto', 'full'] as AccessPreset[]).map((preset) => (
                <button
                  key={preset}
                  data-testid={`access-option-${preset}`}
                  type="button"
                  role="menuitemradio"
                  aria-checked={permission.preset === preset}
                  className={`runtime-menu-item${permission.preset === preset ? ' active' : ''}`}
                  onClick={() => choose(preset)}
                >
                  <span className="runtime-menu-title">{PRESET_LABEL[preset]}</span>
                  <span className="runtime-menu-desc">
                    {preset === 'auto' &&
                    commandSandbox?.available &&
                    commandSandbox.backend.startsWith('linux')
                      ? AUTO_DESC_LINUX
                      : PRESET_DESC[preset]}
                  </span>
                </button>
              ))}
              <button
                type="button"
                role="menuitem"
                className="runtime-menu-item"
                disabled={reviewingRules}
                onClick={async () => {
                  setReviewingRules(true);
                  setRulesStatus('');
                  try {
                    const permissions = window.sprintCoder?.permissions;
                    if (!permissions) throw new Error('Permission service unavailable');
                    setRulesStatus(await permissions.reviewProjectRules(taskId));
                  } catch {
                    setRulesStatus('権限ルールを確認できませんでした。もう一度お試しください。');
                  } finally {
                    setReviewingRules(false);
                  }
                }}
              >
                <span className="runtime-menu-title">
                  {reviewingRules ? '権限ルールを確認中…' : '権限ルールを確認'}
                </span>
                <span className="runtime-menu-desc">
                  自分の全プロジェクト共通のルールと、このプロジェクトのルールを確認します
                </span>
              </button>
              {rulesStatus && (
                <span role="status" className="runtime-menu-desc">
                  {rulesStatus}
                </span>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

function ContextUsageChip({ taskId }: { taskId: string }) {
  const usage = useAppStore((s) => s.contextUsageByTask[taskId]);
  const input = useAppStore((s) => measuredInput(s.contextInput, taskId));
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function handlePointerDown(e: MouseEvent) {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener('mousedown', handlePointerDown);
    return () => document.removeEventListener('mousedown', handlePointerDown);
  }, [open]);

  const pct =
    usage && usage.hardCapTokens > 0
      ? Math.min(999, Math.ceil((usage.usedTokens / usage.hardCapTokens) * 100))
      : null;
  const warning = pct !== null && pct > WARNING_THRESHOLD_PCT;
  const tokens = input ? input.inputTokens.toLocaleString('ja-JP') + 'トークン' : null;
  const limit = input?.effectiveLimit;
  const report = input?.report;
  const ratio = (value: number) =>
    value.toLocaleString('ja-JP') +
    'トークン（' +
    (((input?.inputTokens ?? 0) / value) * 100).toFixed(1) +
    '%）';

  // どちらも分からない間は、何も出さない。
  if (tokens === null && pct === null) return null;

  return (
    <div
      className="ctx-usage-wrap"
      ref={wrapRef}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          setOpen(false);
        }
      }}
    >
      <button
        type="button"
        className="ctx-chip chip-btn"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        title="AIに送る量の内訳を表示"
      >
        {tokens !== null && <>前回送った量 {tokens}</>}
        {pct !== null && (
          <span className={warning ? 'ctx-usage-warning' : undefined}> 引き継ぎ {pct}%</span>
        )}
      </button>
      {open && (
        <div className="ctx-usage-popover" role="dialog" aria-label="AIに送る量の内訳">
          <div className="ctx-usage-total">
            {tokens !== null && <div>前回送った量（実測） {tokens}</div>}
            {limit ? <div>一度に送れる上限 {ratio(limit)}</div> : null}
            {report && (
              <div>
                参考: Strataが示した上限 {ratio(report.reportedLimit)}
                <br />
                取得日時 {new Date(report.observedAt).toLocaleString('ja-JP')}
              </div>
            )}
          </div>
          {usage && pct !== null && (
            <>
              <div className={warning ? 'ctx-usage-total ctx-usage-warning' : 'ctx-usage-total'}>
                引き継ぐ内容（送る前の目安）
                <br />
                {usage.usedTokens.toLocaleString()} / {usage.hardCapTokens.toLocaleString()}{' '}
                トークン（{pct}%）
                <div>会話の記録や目標など、依頼に添える分の上限に対する割合です</div>
              </div>
              <ul className="ctx-usage-list">
                {usage.fragments.map((fragment) => (
                  <li key={fragment.source} className="ctx-usage-row">
                    <span className="ctx-usage-label">{SOURCE_LABEL[fragment.source]}</span>
                    <span className="ctx-usage-tokens">{fragment.tokens.toLocaleString()}</span>
                  </li>
                ))}
                <li className="ctx-usage-row" data-testid="context-project-tokens">
                  <span className="ctx-usage-label">プロジェクト</span>
                  <span className="ctx-usage-tokens">{usage.projectTokens.toLocaleString()}</span>
                </li>
              </ul>
            </>
          )}
        </div>
      )}
    </div>
  );
}
