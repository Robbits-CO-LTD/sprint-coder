import { randomUUID } from 'node:crypto';
import type { ProviderConnection } from '@sprint-coder/contracts';
import { builtinRuntimeForModelSelection } from './connection-identity';
import type { PermissionBroker } from './permission-broker';
import type { PersistenceClient } from './persistence';
import {
  authorizeClaudeProviderEgress,
  authorizeCodexProviderEgress,
  authorizeGrokProviderEgress,
  authorizeOfficialApiProviderEgress,
  type ProviderEgressInput,
} from './provider-egress';
import type { TeamInboxEgress } from './team-inbox';

/**
 * 連絡を道具の返事に添える前に、受け手の接続先へ今送ってよいかを、ふだんの送信と同じ関門で確かめる。
 * CLI の担当は道具の返事をそのまま会社へ送るので、ここが唯一の確認になる。
 */
export function teamInboxEgress(deps: {
  persistence: Pick<
    PersistenceClient,
    'getTask' | 'getTaskModelSelection' | 'getProviderConnection'
  >;
  broker: PermissionBroker;
  trustFor(connection: ProviderConnection): 'trusted-local' | 'trusted-remote';
}): TeamInboxEgress {
  return (recipient, _sender, content) => {
    const { persistence } = deps;
    const selection =
      recipient.kind === 'leader'
        ? persistence.getTaskModelSelection(recipient.taskId)
        : recipient.modelSelection;
    const connectionId = selection?.connectionId ?? null;
    const connection =
      connectionId === null ? null : persistence.getProviderConnection(connectionId);
    const builtin = selection === null ? null : builtinRuntimeForModelSelection(selection);
    const input: ProviderEgressInput = {
      broker: deps.broker,
      task: persistence.getTask(recipient.taskId),
      turnId: randomUUID(),
      prompt: content,
      context: {
        fragments: [],
        projectItems: [],
        projectSnapshotDigest: null,
        usageEvents: [],
        compacted: false,
      },
      now: new Date().toISOString(),
    };
    const kind = builtin?.runtimeKind ?? (connection === null ? recipient.runtimeKind : null);
    if (kind === 'codex') return authorizeCodexProviderEgress(input).allowed;
    if (kind === 'claude') return authorizeClaudeProviderEgress(input).allowed;
    if (kind === 'grok') return authorizeGrokProviderEgress(input).allowed;
    // 接続の無い模擬の担当は、どこにも送らない。
    if (connection === null) return kind === 'mock';
    return authorizeOfficialApiProviderEgress(
      input,
      connection.providerId,
      connection.runtimeKind === 'builtin_cli' ? 'trusted-remote' : deps.trustFor(connection),
    ).allowed;
  };
}
