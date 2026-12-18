type Operation = {
  taskId: string;
  turnId: string;
  selectionId: string;
} & (
  { kind: 'search' } | { kind: 'read'; searchId: string; candidateId: string } | { kind: 'answer' }
);

type Attempt = {
  operation: Operation;
  callId: string;
  approvalId: string;
  settingsGeneration: number;
  policyEpoch: number;
  expiresAt: number;
  target:
    | { kind: 'search'; originalUrl: string; href: string; bodyDigest: string }
    | { kind: 'read'; originalUrl: string; href: string }
    | {
        kind: 'answer';
        connectionId: string;
        modelId: string;
        endpoint: string;
        bodyDigest: string;
        citationRangesDigest: string;
      };
};

type Current = {
  now: number;
  active: boolean;
  stopped: boolean;
  withdrawn: boolean;
  localOnly: boolean;
  policyAllows: boolean;
  attempt: Attempt;
};

function present(value: string): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

function validIdentity(op: Operation): boolean {
  if (!op || !present(op.taskId) || !present(op.turnId) || !present(op.selectionId)) return false;
  return (
    op.kind === 'search' ||
    op.kind === 'answer' ||
    (op.kind === 'read' && present(op.searchId) && present(op.candidateId))
  );
}

// A retry may have a different call ID. Missing identity cannot establish a new selection.
export function compareWebOperations(a: Operation, b: Operation): 'same' | 'different' | 'unknown' {
  if (!validIdentity(a) || !validIdentity(b)) return 'unknown';
  if (
    a.taskId !== b.taskId ||
    a.turnId !== b.turnId ||
    a.selectionId !== b.selectionId ||
    a.kind !== b.kind
  )
    return 'different';
  if (
    a.kind === 'read' &&
    b.kind === 'read' &&
    (a.searchId !== b.searchId || a.candidateId !== b.candidateId)
  )
    return 'different';
  return 'same';
}

function matches(a: string, b: string): boolean {
  return present(a) && a === b;
}

function sameTarget(a: Attempt['target'], b: Attempt['target']): boolean {
  if (a.kind === 'answer' && b.kind === 'answer') {
    return (
      matches(a.connectionId, b.connectionId) &&
      matches(a.modelId, b.modelId) &&
      matches(a.endpoint, b.endpoint) &&
      matches(a.bodyDigest, b.bodyDigest) &&
      matches(a.citationRangesDigest, b.citationRangesDigest)
    );
  }
  if (a.kind === 'answer' || b.kind === 'answer') return false;
  if (!matches(a.originalUrl, b.originalUrl) || !matches(a.href, b.href)) return false;
  return a.kind === 'read'
    ? b.kind === 'read'
    : b.kind === 'search' && matches(a.bodyDigest, b.bodyDigest);
}

function validCounter(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

// Main supplies the binding from the existing one-time consumption and a fresh snapshot.
// Null means no mismatch found. It neither authorizes nor claims a dispatch.
export function webDispatchMismatch(
  evidence: { humanOnce: boolean; consumed: boolean; attempt: Attempt } | null,
  current: Current | null,
):
  | 'missing'
  | 'inactive'
  | 'restricted'
  | 'operation'
  | 'attempt'
  | 'generation'
  | 'expiry'
  | 'target'
  | null {
  if (
    evidence?.humanOnce !== true ||
    evidence.consumed !== true ||
    !evidence.attempt ||
    !current?.attempt
  )
    return 'missing';
  const consumed = evidence.attempt;
  if (current.active !== true || current.stopped !== false || current.withdrawn !== false)
    return 'inactive';
  if (current.localOnly !== false || current.policyAllows !== true) return 'restricted';
  const next = current.attempt;
  if (compareWebOperations(consumed.operation, next.operation) !== 'same') return 'operation';
  if (!matches(consumed.callId, next.callId) || !matches(consumed.approvalId, next.approvalId))
    return 'attempt';
  if (
    !validCounter(consumed.settingsGeneration) ||
    !validCounter(consumed.policyEpoch) ||
    consumed.settingsGeneration !== next.settingsGeneration ||
    consumed.policyEpoch !== next.policyEpoch
  )
    return 'generation';
  if (
    !validCounter(current.now) ||
    !validCounter(consumed.expiresAt) ||
    consumed.expiresAt !== next.expiresAt ||
    current.now >= consumed.expiresAt
  )
    return 'expiry';
  if (
    !consumed.target ||
    !next.target ||
    consumed.operation.kind !== consumed.target.kind ||
    next.operation.kind !== next.target.kind ||
    !sameTarget(consumed.target, next.target)
  )
    return 'target';
  return null;
}
