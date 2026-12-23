import { createHash, randomUUID } from 'node:crypto';
import type { EffectiveWorkspaceSet } from '@sprint-coder/contracts';
import { createToolDefinition, createToolId, type ToolDefinition } from '@sprint-coder/domain';
import {
  fileRevisionIdentityDigest,
  type FileRevisionReference,
  type FileRevisionRegistry,
} from './file-revision';
import {
  EditEffectRefusedError,
  type EditSagaApplyRequest,
  type EditSagaSnapshot,
} from './edit-saga';
import {
  PatchValidationError,
  prepareStructuredPatch,
  type StructuredPatchOperation,
} from './structured-patch';
import { describeAnchorFailure } from './anchor-failure-message';
import { MaskedCopies } from './masked-copies';
import { isIssuedPathGuard, revalidatePathGuard, type PathGuard } from './path-guard';
import {
  assessProviderDisclosure,
  assessStrictProviderDisclosure,
  WITHHELD_FILE,
  type ProviderDisclosureAssessment,
} from './provider-disclosure-classifier';

// The agent's edit tool.
//
// It is defined here but published nowhere by default. Workspace mutation is governed by
// `native-mutation-platform-gate.ts`, which is the single decision point for whether the Edit Saga's
// native authority may activate at all, and `index.ts` is the only place that evaluates it. This
// module therefore takes its dependencies as an argument that `index.ts` supplies *only* when that
// gate allows — so a closed gate does not disable the tool, it means the tool was never registered
// and the model never sees it. That is deliberately not the same thing as a tool that exists and
// refuses: a model shown an edit tool that always fails will keep trying it.
//
// Everything the model can reach goes through `prepareStructuredPatch`, which validates the whole
// batch against a pinned file revision before a byte is written, and then through the Edit Saga,
// which is what makes a partly-applied patch impossible. Nothing here writes to disk itself.

export const WORKSPACE_PATCH_TOOL: ToolDefinition = createToolDefinition({
  toolId: createToolId({
    provider: 'builtin',
    namespace: 'workspace',
    name: 'patch',
    version: '1',
  }),
  providerName: 'apply_patch',
  description:
    'Edit workspace files through the recoverable Edit Saga. Read the file first. A single-file request MUST include the top-level path (workspace-relative filename) AND edits containing exact oldText/newText pairs. Alternatively provide operations for a batch; every update/delete/rename needs the revision returned by read_file (version and tokenId). Never invent a revision. Prefer short, unique single-line anchors copied from the latest read. Multi-line oldText/newText values must contain actual line breaks after decoding, not literal backslash-n text. New add operations need content; rename needs destination. After editing, read the file back with read_file before finishing.',
  kind: 'fileWrite',
  schemaVersion: 1,
  inputSchema: {
    type: 'object',
    properties: {
      rootId: { type: 'string' },
      path: { type: 'string' },
      edits: {
        type: 'array',
        minItems: 1,
        items: {
          type: 'object',
          properties: { oldText: { type: 'string' }, newText: { type: 'string' } },
          required: ['oldText', 'newText'],
          additionalProperties: false,
        },
      },
      operations: {
        type: 'array',
        minItems: 1,
        maxItems: 100,
        items: {
          type: 'object',
          properties: {
            kind: { type: 'string', enum: ['add', 'update', 'delete', 'rename', 'mkdir'] },
            path: { type: 'string' },
            destination: { type: 'string' },
            content: { type: 'string' },
            revision: {
              type: 'object',
              properties: {
                version: { type: 'integer', const: 1 },
                tokenId: { type: 'string' },
              },
              required: ['version', 'tokenId'],
              additionalProperties: false,
            },
            edits: {
              type: 'array',
              minItems: 1,
              items: {
                type: 'object',
                properties: { oldText: { type: 'string' }, newText: { type: 'string' } },
                required: ['oldText', 'newText'],
                additionalProperties: false,
              },
            },
          },
          required: ['kind', 'path'],
          additionalProperties: false,
          allOf: [
            {
              if: {
                properties: { kind: { enum: ['update', 'delete', 'rename'] } },
                required: ['kind'],
              },
              then: { required: ['revision'] },
            },
            {
              if: { properties: { kind: { const: 'add' } }, required: ['kind'] },
              then: { required: ['content'] },
            },
            {
              if: { properties: { kind: { const: 'update' } }, required: ['kind'] },
              then: { required: ['edits'] },
            },
            {
              if: { properties: { kind: { const: 'rename' } }, required: ['kind'] },
              then: { required: ['destination'] },
            },
          ],
        },
      },
    },
    allOf: [
      {
        if: { not: { required: ['operations'] } },
        then: { required: ['path', 'edits'] },
      },
    ],
    additionalProperties: false,
  },
  outputSchema: { type: 'object' },
  sideEffect: 'write',
  risk: 'high',
  requiredCapabilities: ['workspace.read', 'workspace.write'],
  executionTarget: 'main',
  implementationKind: 'built-in',
  priority: 10,
  workspaceBinding: { kind: 'any' },
  providerCompatibility: ['*'],
});

export const WORKSPACE_CREATE_FILE_TOOL: ToolDefinition = createToolDefinition({
  toolId: createToolId({
    provider: 'builtin',
    namespace: 'workspace',
    name: 'create-file',
    version: '1',
  }),
  providerName: 'create_file',
  description:
    'Create one new UTF-8 file at path with content (up to 1 MiB, optional rootId). The parent must exist. Never overwrites an existing file.',
  kind: 'fileWrite',
  schemaVersion: 1,
  inputSchema: {
    type: 'object',
    properties: {
      rootId: { type: 'string' },
      path: { type: 'string' },
      content: { type: 'string' },
    },
    required: ['path', 'content'],
    additionalProperties: false,
  },
  outputSchema: { type: 'object' },
  sideEffect: 'write',
  risk: 'high',
  requiredCapabilities: ['workspace.write'],
  executionTarget: 'main',
  implementationKind: 'built-in',
  priority: 10,
  workspaceBinding: { kind: 'any' },
  providerCompatibility: ['*'],
});

export const WORKSPACE_CREATE_DIRECTORY_TOOL: ToolDefinition = createToolDefinition({
  toolId: createToolId({
    provider: 'builtin',
    namespace: 'workspace',
    name: 'create-directory',
    version: '1',
  }),
  providerName: 'create_directory',
  description:
    'Create one directory at path (optional rootId) under an existing parent. No recursive creation or replacement.',
  kind: 'fileWrite',
  schemaVersion: 1,
  inputSchema: {
    type: 'object',
    properties: { rootId: { type: 'string' }, path: { type: 'string' } },
    required: ['path'],
    additionalProperties: false,
  },
  outputSchema: { type: 'object' },
  sideEffect: 'write',
  risk: 'high',
  requiredCapabilities: ['workspace.write'],
  executionTarget: 'main',
  implementationKind: 'built-in',
  priority: 10,
  workspaceBinding: { kind: 'any' },
  providerCompatibility: ['*'],
});

export type WorkspacePatchDeps = Readonly<{
  turnWorkspaceSetFor: (taskId: string, turnId: string) => EffectiveWorkspaceSet | null;
  turnRootMutationBindingsFor: (
    turnId: string,
  ) => ReadonlyMap<string, { workspaceKey: string; rootIdentityDigest: string }>;
  revisions: FileRevisionRegistry;
  apply: (request: EditSagaApplyRequest) => Promise<EditSagaSnapshot>;
  supportsPatch?: boolean;
  createDirectory?: (input: {
    taskId: string;
    turnId: string;
    rootId: string;
    path: string;
    guard: PathGuard;
    boundary?: PreparedWorkspaceBoundary;
  }) => Promise<unknown>;
  policyEpochFor: (taskId: string) => number;
  /** What `read_file` hands over of a file in this Turn, where that is not the ordinary copy. */
  assessFile?: (content: string, path: string) => ProviderDisclosureAssessment;
  newId?: () => string;
  now?: () => string;
}>;

export type WorkspacePatchContext = Readonly<{ taskId: string; turnId: string }>;
export type PreparedWorkspaceBoundary = Readonly<{
  workspace: EffectiveWorkspaceSet;
  mutationBinding?: Readonly<{ workspaceKey: string; rootIdentityDigest: string }>;
}>;

/**
 * Raised for a failure the model can act on, carrying the text it should be shown.
 *
 * Distinct from an ordinary error because the two want opposite handling: an anchor that missed is
 * a normal step in editing and the model should get the diagnosis and retry, while a missing
 * Workspace or a failed Saga is not something it can fix by rewording.
 */
export class WorkspacePatchRejection extends Error {
  constructor(
    message: string,
    /** What to say instead where the lines of the file in `message` cannot be sent as they are. */
    readonly withoutFileText?: string,
  ) {
    super(message);
    this.name = 'WorkspacePatchRejection';
  }
}

/** What the model can do after a refusal: the same edit is refused the same way every time. */
const REFUSED_EDIT_GUIDANCE =
  'この操作ではファイルは何も変更されていません。同じ編集を繰り返しても結果は変わりません。exec_command を使える場合は、コマンドでこのファイルを変更または削除してください。使えない場合は、この理由を報告してください。';

// A step the Edit Saga refused before changing anything leaves the whole patch unapplied; its reason
// goes back to the model as a rejected patch it can act on.
async function applyPatchSaga(
  deps: WorkspacePatchDeps,
  request: EditSagaApplyRequest,
): Promise<EditSagaSnapshot> {
  try {
    return await deps.apply(request);
  } catch (error) {
    if (error instanceof EditEffectRefusedError)
      throw new WorkspacePatchRejection(`${error.message}。${REFUSED_EDIT_GUIDANCE}`);
    throw error;
  }
}

export async function executeWorkspacePatch(
  input: unknown,
  context: WorkspacePatchContext,
  deps: WorkspacePatchDeps,
  approvedGuard: PathGuard,
  approvedReadGuard: PathGuard,
  boundary?: PreparedWorkspaceBoundary,
): Promise<{
  rootId: string;
  path: string;
  sagaId: string;
  state: string;
  edits: number;
  kind: 'update';
  note?: string;
}> {
  const request = parseInput(input);
  const workspace = boundary?.workspace ?? deps.turnWorkspaceSetFor(context.taskId, context.turnId);
  if (workspace === null) throw new Error('apply_patch requires a sealed Turn Workspace snapshot');
  if (workspace.roots.length === 0) throw new Error('apply_patch requires a selected Workspace');
  const requestedRootId = request.rootId ?? workspace.primaryRootId;
  const root = workspace.roots.find(({ rootId }) => rootId === requestedRootId);
  if (root === undefined) throw new Error('apply_patch requires a valid Workspace rootId');
  const mutationBinding =
    boundary?.mutationBinding ??
    (workspace.source === 'project'
      ? deps.turnRootMutationBindingsFor(context.turnId).get(root.rootId)
      : undefined);
  if (workspace.source === 'project' && mutationBinding === undefined)
    throw new Error('apply_patch Turn Workspace identity is incomplete');
  const expectedRootIdentityDigest = mutationBinding?.rootIdentityDigest;

  const owner = { taskId: context.taskId, turnId: context.turnId };
  const policyEpoch = deps.policyEpochFor(context.taskId);
  // Read pins the revision the patch is validated against, so a file that changes between this
  // read and the write is a rejected patch rather than a silently clobbered edit.
  const revision = await deps.revisions.readGuarded({
    owner,
    guard: approvedReadGuard,
    policyEpoch,
  });

  let plan;
  try {
    plan = await prepareStructuredPatch({
      owner,
      rootId: root.rootId,
      workspacePath: root.path,
      ...(expectedRootIdentityDigest === undefined ? {} : { expectedRootIdentityDigest }),
      policyEpoch,
      registry: deps.revisions,
      operations: [
        {
          kind: 'update',
          path: request.path,
          revision: revision.reference,
          edits: request.edits,
        },
      ],
    });
  } catch (error) {
    // The whole point of the recovery payload: the model is told what is there now and can retry
    // without re-reading. Anything without one falls through as an ordinary failure.
    if (error instanceof PatchValidationError) {
      const described = describeAnchorFailure(
        withoutHiddenText(
          error,
          (deps.assessFile ?? assessProviderDisclosure)(revision.content, request.path),
        ),
      );
      const line = error.recovery?.nearest?.line;
      throw new WorkspacePatchRejection(
        described ?? error.message,
        line === undefined
          ? undefined
          : `編集する場所が見つかりません。ファイルの内容が、指定した文と違っています。${line} 行目の近くを read_file で読み直し、今の文で指定し直してください。`,
      );
    }
    throw error;
  }
  assertApprovedPatchTarget(plan, approvedGuard, 'update');
  assertNoRedactionWrittenBack(plan, [request.edits]);

  const saga = await applyPatchSaga(deps, {
    id: (deps.newId ?? randomUUID)(),
    taskId: context.taskId,
    turnId: context.turnId,
    operationId: (deps.newId ?? randomUUID)(),
    plan,
    ...(mutationBinding === undefined
      ? {}
      : {
          mutationBinding: {
            rootId: root.rootId,
            workspacePath: root.path,
            workspaceKey: mutationBinding.workspaceKey,
            rootIdentityDigest: mutationBinding.rootIdentityDigest,
          },
        }),
    createdAt: (deps.now ?? (() => new Date().toISOString()))(),
  });
  // A Saga that did not commit left the file as it was; reporting the state rather than throwing
  // lets the model see the difference between "rejected" and "applied".
  return {
    rootId: root.rootId,
    path: request.path,
    sagaId: saga.id,
    state: saga.state,
    edits: request.edits.length,
    kind: 'update',
    ...noteOfMasks(deps, context, plan, saga),
  };
}

export async function executeWorkspacePatchBatch(
  input: unknown,
  context: WorkspacePatchContext,
  deps: WorkspacePatchDeps,
  approvedGuards: readonly PathGuard[],
  boundary?: PreparedWorkspaceBoundary,
): Promise<{
  rootId: string;
  paths: readonly string[];
  sagaId: string;
  state: string;
  operations: number;
  changes: readonly { path: string; kind: 'add' | 'update' | 'delete' }[];
  note?: string;
}> {
  const request = parseBatchInput(input);
  const workspace = boundary?.workspace ?? deps.turnWorkspaceSetFor(context.taskId, context.turnId);
  if (workspace === null) throw new Error('apply_patch requires a sealed Turn Workspace snapshot');
  const requestedRootId = request.rootId ?? workspace.primaryRootId;
  const root = workspace.roots.find(({ rootId }) => rootId === requestedRootId);
  if (root === undefined) throw new Error('apply_patch requires a valid Workspace rootId');
  const mutationBinding =
    boundary?.mutationBinding ??
    (workspace.source === 'project'
      ? deps.turnRootMutationBindingsFor(context.turnId).get(root.rootId)
      : undefined);
  if (workspace.source === 'project' && mutationBinding === undefined)
    throw new Error('apply_patch Turn Workspace identity is incomplete');
  const plan = await prepareStructuredPatch({
    owner: { taskId: context.taskId, turnId: context.turnId },
    rootId: root.rootId,
    workspacePath: root.path,
    ...(mutationBinding === undefined
      ? {}
      : { expectedRootIdentityDigest: mutationBinding.rootIdentityDigest }),
    policyEpoch: deps.policyEpochFor(context.taskId),
    registry: deps.revisions,
    operations: request.operations,
  });
  assertApprovedBatchTargets(plan, approvedGuards);
  assertNoRedactionWrittenBack(
    plan,
    request.operations.map((operation) => (operation.kind === 'update' ? operation.edits : [])),
  );
  await assertNoCopiedValueLost(plan, context.taskId, MaskedCopies.of(deps.revisions));
  const saga = await applyPatchSaga(deps, {
    id: (deps.newId ?? randomUUID)(),
    taskId: context.taskId,
    turnId: context.turnId,
    operationId: (deps.newId ?? randomUUID)(),
    plan,
    ...(mutationBinding === undefined
      ? {}
      : {
          mutationBinding: {
            rootId: root.rootId,
            workspacePath: root.path,
            workspaceKey: mutationBinding.workspaceKey,
            rootIdentityDigest: mutationBinding.rootIdentityDigest,
          },
        }),
    createdAt: (deps.now ?? (() => new Date().toISOString()))(),
  });
  return {
    rootId: root.rootId,
    paths: plan.operations.flatMap((operation) =>
      operation.destination === null ? [operation.path] : [operation.path, operation.destination],
    ),
    sagaId: saga.id,
    state: saga.state,
    operations: plan.operations.length,
    ...noteOfMasks(deps, context, plan, saga),
    changes: plan.operations.flatMap((operation) => {
      if (operation.kind === 'mkdir') return [];
      if (operation.kind === 'rename')
        return [
          { path: operation.path, kind: 'delete' as const },
          { path: operation.destination!, kind: 'add' as const },
        ];
      return [
        {
          path: operation.path,
          kind: operation.kind === 'add' ? ('add' as const) : operation.kind,
        },
      ];
    }),
  };
}

const HIDDEN_LINE_MESSAGE =
  '伏せ字 [REDACTED…] を書き込もうとしたため、変更していません。その行を編集範囲から外してやり直してください。';

const MOVED_MASK_MESSAGE =
  '伏せ字 [REDACTED…] を含む文を書きながら、秘密を含むファイルを削除しようとしたため、変更していません。元の値が失われます。ファイルを移す時は rename を使ってください。';

const LOST_VALUE_MESSAGE =
  '伏せ字 [REDACTED…] にした値の行を消しながら、その伏せ字を別の場所に書こうとしたため、変更していません。元の値が失われます。値の行は元の場所に残してください。';

const MASKED_ANCHOR_MESSAGE =
  'oldText の伏せ字 [REDACTED…] が、伏せ字にした別の値の行とも同じに見え、どちらの行か決められないため、変更していません。伏せ字の無い前後の行を目印として oldText に足してください（次の行の項目名だけでも構いません）。値の行は元のまま残してください。';

type StructuredPatchPlan = Awaited<ReturnType<typeof prepareStructuredPatch>>;

/** What a committed patch wrote is remembered, and whoever wrote a mask is told where the value is. */
function noteOfMasks(
  { revisions }: WorkspacePatchDeps,
  { taskId }: WorkspacePatchContext,
  { operations }: StructuredPatchPlan,
  { state }: EditSagaSnapshot,
): { note?: string } {
  if (state !== 'committed') return {};
  const note = MaskedCopies.of(revisions).record(taskId, operations);
  return note === undefined ? {} : { note };
}

/** Refuses to delete a file whose masked copy an earlier call wrote: only that file has the values. */
async function assertNoCopiedValueLost(
  { operations }: StructuredPatchPlan,
  taskId: string,
  copies: MaskedCopies,
): Promise<void> {
  if (!copies.has(taskId)) return;
  for (const { path, preImage, postImage } of operations) {
    if (preImage === null || postImage !== null) continue;
    const held = new Set(preImage.split(/\r?\n/u).map((line) => line.trim()));
    const masks = new Set(
      [assessProviderDisclosure, assessStrictProviderDisclosure]
        .flatMap((assess) => assess(preImage, path).redactedContent.split(/\r?\n/u))
        .map((line) => line.trim())
        .filter((line) => line.includes('[REDACTED') && !held.has(line)),
    );
    const copy = masks.size === 0 ? undefined : await copies.find(taskId, masks, operations);
    if (copy !== undefined)
      throw new WorkspacePatchRejection(
        `前に書いた「${copy}」に伏せ字 [REDACTED…] があり、本当の値は「${path}」にしか残っていないため、削除していません。ファイルを移す時は、「${copy}」を消してから rename を使ってください。値が要らない時は、「${copy}」の伏せ字を環境変数などの参照に書き直してから削除してください。`,
      );
  }
}

type TextEdits = readonly Readonly<{ oldText: string; newText: string }>[];

/** Where the edits change the text, in order, without what each of them writes again as it was. */
function changesOf(text: string, edits: TextEdits): { from: number; to: number }[] {
  return edits
    .filter(({ oldText, newText }) => oldText !== newText)
    .map(({ oldText, newText }) => {
      let to = oldText.length;
      let end = newText.length;
      while (to > 0 && end > 0 && oldText[to - 1] === newText[end - 1]) {
        to -= 1;
        end -= 1;
      }
      let from = 0;
      while (from < to && from < end && oldText[from] === newText[from]) from += 1;
      const at = text.indexOf(oldText);
      return { from: at + from, to: at + to };
    })
    .sort((left, right) => left.from - right.from || left.to - right.to);
}

/**
 * Whether an anchor on a mask the file really holds reads like another place in a copy of the file.
 * It is unique in the file, so that other place is a value the copy masks, and may be the one meant.
 */
function anchorsElsewhere(text: string, copies: readonly string[], edits: TextEdits): boolean {
  const own = [...text.matchAll(/\[REDACTED[A-Z_]*\]?/gu)];
  const breaks = (within: string, to = within.length): number => {
    let count = 0;
    for (let at = within.indexOf('\n'); at >= 0 && at < to; at = within.indexOf('\n', at + 1))
      count += 1;
    return count;
  };
  return edits.some(({ oldText }) => {
    const at = text.indexOf(oldText);
    if (!own.some(({ 0: mask, index }) => at < index + mask.length && index < at + oldText.length))
      return false;
    return copies.some((copy) => {
      const shown = copy.indexOf(oldText);
      // It was not taken from this copy.
      if (shown < 0) return false;
      if (copy.includes(oldText, shown + 1)) return true;
      // A key of many lines is masked as one, so some lines may be gone above the same place.
      const gone = breaks(text, at) - breaks(copy, shown);
      return gone < 0 || gone > breaks(text) - breaks(copy);
    });
  });
}

/**
 * A failed anchor is answered with the file's current text. The agent that anchored to a masked line
 * must not get the real line back that way, so text the masked copy does not hold is left out.
 */
function withoutHiddenText(
  error: PatchValidationError,
  assessed: ProviderDisclosureAssessment,
): PatchValidationError {
  const nearest = error.recovery?.nearest;
  if (nearest === undefined || nearest === null) return error;
  if (assessed.classification === 'safe' || assessed.redactedContent.includes(nearest.text))
    return error;
  throw new WorkspacePatchRejection(
    `編集する場所が見つかりません。${nearest.line} 行目の近くには伏せ字 [REDACTED…] にした値があります。その行を編集範囲から外してやり直してください。`,
  );
}

/**
 * The agent read this file with its secrets masked. Writing a mask back would replace the real value
 * in the file, so a patch that adds one is refused before anything is written. Lines are compared,
 * not counts: one mask must not be traded for another. A new file, and a file that was shown as it
 * is, may hold the text for its own reasons, unless the same patch deletes a file with a secret: then
 * the mask would be all that is left of the value. A line of such a file that itself holds the text may
 * move: once in the whole patch, to a file that does not have it already, whatever the order. Where
 * the patch takes out a line whose value was masked and that the agent was shown just like it, in any
 * file, it cannot be told which of the two it writes, and the patch is refused. So is an edit that is
 * anchored to a mask which reads like such a line (`anchorsElsewhere`).
 */
function assertNoRedactionWrittenBack(
  plan: Awaited<ReturnType<typeof prepareStructuredPatch>>,
  /** Those of each operation of the plan. */
  edits: readonly TextEdits[],
): void {
  const linesOf = (text: string): string[] => text.split(/\r?\n/u).map((line) => line.trim());
  const masked = (text: string): string[] =>
    linesOf(text).filter((line) => line.includes('[REDACTED'));
  const hidden = (preImage: string | null, path: string): boolean =>
    preImage !== null && assessProviderDisclosure(preImage, path).classification !== 'safe';
  const judged = new Map<string, string[]>();
  /** Either copy may have been read, as the preset may have changed since. */
  const copiesOf = (preImage: string, path: string): string[] => {
    const copies =
      judged.get(path) ??
      [assessProviderDisclosure, assessStrictProviderDisclosure].map(
        (assess) => assess(preImage, path).redactedContent,
      );
    judged.set(path, copies);
    return copies;
  };
  /** Each line of a file that a copy of it shows with a mask in place of a value, once. */
  const maskedLines = (preImage: string, path: string): { masks: string[]; value: string }[] => {
    const copies = copiesOf(preImage, path).map(linesOf);
    return linesOf(preImage).flatMap((value, index) => {
      const masks = copies
        .map((copy) => copy[index] ?? '')
        .filter((mask) => mask.includes('[REDACTED') && mask !== value);
      return masks.length > 0 ? [{ masks, value }] : [];
    });
  };
  const deleted = plan.operations.filter(
    ({ path, preImage, postImage }) => postImage === null && hidden(preImage, path),
  );
  /** The lines of `lines` that `held` does not have, each of its lines counted once. */
  const missing = (lines: readonly string[], held: readonly string[]): string[] => {
    const left = new Map<string, number>();
    for (const line of held) left.set(line, (left.get(line) ?? 0) + 1);
    return lines.filter((line) => {
      const count = left.get(line) ?? 0;
      if (count > 0) left.set(line, count - 1);
      return count === 0;
    });
  };
  const added = plan.operations.map(({ path, preImage, postImage }) => ({
    path,
    preImage,
    lines: postImage === null ? [] : missing(masked(postImage), masked(preImage ?? '')),
  }));
  const written = added.flatMap(({ lines }) => lines);
  /** What the agent was shown for the lines with a value that are nowhere once the patch is done. */
  const lost = new Set<string>();
  // One file alone may not hold a mask it did not have, whatever it loses.
  if (written.length > 0 && plan.operations.length > 1) {
    const gone = new Set(
      missing(
        plan.operations.flatMap(({ preImage }) => linesOf(preImage ?? '')),
        plan.operations.flatMap(({ postImage }) => linesOf(postImage ?? '')),
      ),
    );
    for (const { path, preImage, postImage } of plan.operations)
      if (preImage !== null && preImage !== postImage)
        for (const { masks, value } of maskedLines(preImage, path))
          if (gone.has(value)) for (const mask of masks) lost.add(mask);
  }
  const movable = deleted
    .flatMap(({ preImage }) => masked(preImage!))
    .filter((line) => !lost.has(line));
  const refused = new Set(missing(written, movable));
  /** Whether an edit writes such a mask where a line that reads like it was taken out. */
  const replaced = (
    { path, preImage, postImage }: (typeof plan.operations)[number],
    operation: number,
  ): boolean => {
    if (preImage === null || postImage === null || preImage === postImage) return false;
    const own = new Set(masked(preImage));
    if (own.size === 0) return false;
    const alike = maskedLines(preImage, path).filter(({ masks }) =>
      masks.some((mask) => own.has(mask)),
    );
    const values = alike.map(({ value }) => value);
    const masks = new Set(alike.flatMap((line) => line.masks.filter((mask) => own.has(mask))));
    const [before, after] = [linesOf(preImage), linesOf(postImage)];
    if (missing(values, after).length === 0) return false;
    let start = 0;
    while (start < before.length && before[start] === after[start]) start += 1;
    let same = 0;
    const rest = Math.min(before.length, after.length) - start;
    while (same < rest && before.at(-1 - same) === after.at(-1 - same)) same += 1;
    if (!after.slice(start, after.length - same).some((line) => masks.has(line))) return false;
    // A mask between two edits may stand as it was. Then nothing is lost while the values stay too.
    const changes = changesOf(preImage, edits[operation]!);
    const copies = copiesOf(preImage, path)
      .filter((copy) => copy !== WITHHELD_FILE)
      .map(linesOf);
    let next = 0;
    const changesValue = before.some((value, index) => {
      const at = preImage.indexOf(value, next);
      next = preImage.indexOf('\n', at + value.length) + 1;
      const isChanged = copies.map((copy) => {
        const shown = copy[index] ?? '';
        if (shown === value) return false;
        // The rest of a value of many lines is shown as empty lines.
        const head = shown.slice(0, Math.max(0, shown.indexOf('[REDACTED')));
        const tail = shown.slice(shown.lastIndexOf(']') + 1);
        const isAround =
          head.length + tail.length < value.length &&
          value.startsWith(head) &&
          value.endsWith(tail);
        const from = at + (isAround ? head.length : 0);
        const to = at + value.length - (isAround ? tail.length : 0);
        return changes.some((change) => change.from < to && change.to > from);
      });
      // What one copy shows may be changed by who read it there, but not where such a mask stands for it.
      return copies.some((copy) => masks.has(copy[index] ?? ''))
        ? isChanged.includes(true)
        : !isChanged.includes(false);
    });
    if (changesValue) return true;
    // The lines that lie whole between the changes.
    const text = `\n${preImage}\n`;
    const untouched = [...changes, { from: preImage.length + 1, to: 0 }].flatMap(
      ({ from }, index) =>
        linesOf(text.slice(index === 0 ? 0 : changes[index - 1]!.to + 1, from + 1)).slice(1, -1),
    );
    return missing(after, untouched).some((line) => masks.has(line));
  };
  if (
    added.some(
      ({ lines, path, preImage }) =>
        lines.some((line) => refused.has(line)) && hidden(preImage, path),
    ) ||
    plan.operations.some(replaced)
  )
    throw new WorkspacePatchRejection(HIDDEN_LINE_MESSAGE);
  if (deleted.length > 0 && refused.size > 0) throw new WorkspacePatchRejection(MOVED_MASK_MESSAGE);
  if (written.some((line) => lost.has(line))) throw new WorkspacePatchRejection(LOST_VALUE_MESSAGE);
  if (
    plan.operations.some(
      ({ path, preImage, postImage }, operation) =>
        preImage !== null &&
        preImage !== postImage &&
        edits[operation]!.length > 0 &&
        preImage.includes('[REDACTED') &&
        anchorsElsewhere(preImage, copiesOf(preImage, path), edits[operation]!),
    )
  )
    throw new WorkspacePatchRejection(MASKED_ANCHOR_MESSAGE);
}

function assertApprovedBatchTargets(
  plan: Awaited<ReturnType<typeof prepareStructuredPatch>>,
  guards: readonly PathGuard[],
): void {
  const approved = new Set(
    guards
      .filter((guard) => isIssuedPathGuard(guard))
      .map((guard) => `${guard.operation}\0${guard.resolvedPath}`),
  );
  for (const operation of plan.operations) {
    if (!approved.has(`write\0${operation.canonicalPath}`))
      throw new Error('Workspace batch mutation source was not authorized');
    if (
      operation.canonicalDestination !== null &&
      !approved.has(`write\0${operation.canonicalDestination}`)
    )
      throw new Error('Workspace batch mutation destination was not authorized');
  }
}

/** Main identifies the original user request. Nothing in the model's arguments selects it. */
export type HandoffCreateRequest = Readonly<{
  messageId: string;
  // Only a positively identified new request may allocate an operation.
  prior: 'new' | 'unknown' | { turnId: string; callId: string; sagaId: string; planDigest: string };
  findEditSaga(taskId: string, turnId: string, operationId: string): EditSagaSnapshot | null;
  getEditSaga(id: string): EditSagaSnapshot;
  // Main checks the resolved workspace.write card, runtime call, entry and snapshot separately.
  approved(target: HandoffTarget): boolean;
}>;

type HandoffTarget = Readonly<
  WorkspacePatchContext & {
    messageId: string;
    callId: string;
    rootId: string;
    path: string;
    contentHash: string;
    policyEpoch: number;
  }
>;

export function handoffOperationId(
  { taskId, turnId }: WorkspacePatchContext,
  callId: string,
): string {
  return (
    'handoff-v1-' +
    createHash('sha256')
      .update(JSON.stringify([taskId, turnId, 'create_file', callId]))
      .digest('hex')
  );
}

// apply(existing) may initiate recovery. Never enter it to discover an earlier outcome.
export function requireNewHandoff(
  request: HandoffCreateRequest,
  context: WorkspacePatchContext,
  callId: string,
): string {
  const { taskId } = context;
  const prior = request.prior;
  if (!request.messageId || !callId || !prior || prior === 'unknown')
    throw new Error('Unconfirmed handoff');
  const turnId = prior === 'new' ? context.turnId : prior.turnId;
  const originalCall = prior === 'new' ? callId : prior.callId;
  if (!turnId || !originalCall) throw new Error('Unconfirmed handoff');
  const operationId = handoffOperationId({ taskId, turnId }, originalCall);
  const existing = request.findEditSaga(taskId, turnId, operationId);
  if (existing === null && prior === 'new') return operationId;
  if (
    !existing ||
    existing.taskId !== taskId ||
    existing.turnId !== turnId ||
    existing.operationId !== operationId ||
    (prior !== 'new' && (existing.id !== prior.sagaId || existing.planDigest !== prior.planDigest))
  ) {
    throw new Error('Unconfirmed handoff');
  }
  const original = request.getEditSaga(existing.id);
  if (
    original.id !== existing.id ||
    original.taskId !== taskId ||
    original.turnId !== turnId ||
    original.operationId !== operationId ||
    original.planDigest !== existing.planDigest ||
    original.revision !== existing.revision ||
    original.state !== existing.state
  ) {
    throw new Error('Conflicting handoff records');
  }
  throw new Error('Handoff already issued');
}

export type HandoffCreateCall = Readonly<{
  request: HandoffCreateRequest;
  target: HandoffTarget;
  operationId: string;
  current(): boolean;
}>;

function verifyHandoff(
  call: HandoffCreateCall,
  context: WorkspacePatchContext,
  guard: PathGuard,
  path: string,
  content: string,
  epoch: number,
) {
  const { target, request, operationId } = call;
  if (
    !call.current() ||
    target.taskId !== context.taskId ||
    target.turnId !== context.turnId ||
    target.messageId !== request.messageId ||
    target.rootId !== guard.rootId ||
    target.path !== path ||
    target.policyEpoch !== epoch ||
    target.contentHash !== createHash('sha256').update(content).digest('hex') ||
    requireNewHandoff(request, context, target.callId) !== operationId ||
    request.approved(target) !== true
  )
    throw new Error('Handoff binding changed');
}

type CreateBinding = Pick<EditSagaSnapshot, 'rootId' | 'workspaceKey' | 'rootIdentityDigest'>;

// A standalone Task issues an unbound add. SQLite keeps its null rootId but fills
// the key and identity from the Task. Only the owning Turn's seal can predict them.
function taskCreateBinding(
  deps: WorkspacePatchDeps,
  context: WorkspacePatchContext,
  workspace: EffectiveWorkspaceSet,
  guard: PathGuard,
): CreateBinding {
  const current = deps.turnWorkspaceSetFor(context.taskId, context.turnId);
  const root = current?.roots[0];
  if (
    !isIssuedPathGuard(guard) ||
    current?.source !== 'task' ||
    current.digest !== workspace.digest ||
    current.roots.length !== 1 ||
    !root ||
    root.role !== 'primary' ||
    root.status !== 'available' ||
    root.rootId !== context.taskId ||
    root.rootId !== current.primaryRootId ||
    root.rootId !== guard.rootId ||
    root.path !== guard.workspacePath ||
    workspace.roots.length !== 1 ||
    workspace.primaryRootId !== root.rootId ||
    workspace.roots[0]?.path !== root.path
  )
    throw new Error('Unconfirmed handoff');
  const bindings = deps.turnRootMutationBindingsFor(context.turnId);
  const seal = bindings.get(root.rootId);
  if (
    bindings.size !== 1 ||
    !seal?.workspaceKey ||
    seal.rootIdentityDigest !== guard.rootIdentityDigest
  )
    throw new Error('Unconfirmed handoff');
  return {
    rootId: null,
    workspaceKey: seal.workspaceKey,
    rootIdentityDigest: seal.rootIdentityDigest,
  };
}

export async function executeWorkspaceCreateFile(
  input: unknown,
  context: WorkspacePatchContext,
  deps: WorkspacePatchDeps,
  approvedGuard: PathGuard,
  boundary?: PreparedWorkspaceBoundary,
  handoff?: HandoffCreateCall,
): Promise<{
  rootId: string;
  path: string;
  sagaId: string;
  state: string;
  kind: 'add';
  note?: string;
  /** Approved destination of this committed add. Content read-back is a separate check. */
  absolutePath?: string;
}> {
  const request = parseCreateFileInput(input);
  const verify = () => {
    if (handoff)
      verifyHandoff(
        handoff,
        context,
        approvedGuard,
        request.path,
        request.content,
        deps.policyEpochFor(context.taskId),
      );
  };
  verify();
  const workspace = boundary?.workspace ?? deps.turnWorkspaceSetFor(context.taskId, context.turnId);
  if (workspace === null) throw new Error('create_file requires a sealed Turn Workspace snapshot');
  if (workspace.roots.length === 0) throw new Error('create_file requires a selected Workspace');
  const requestedRootId = request.rootId ?? workspace.primaryRootId;
  const root = workspace.roots.find(({ rootId }) => rootId === requestedRootId);
  if (root === undefined || (handoff && root.rootId !== approvedGuard.rootId))
    throw new Error('create_file requires a valid Workspace rootId');
  const mutationBinding =
    boundary?.mutationBinding ??
    (workspace.source === 'project'
      ? deps.turnRootMutationBindingsFor(context.turnId).get(root.rootId)
      : undefined);
  if (workspace.source === 'project' && mutationBinding === undefined)
    throw new Error('create_file Turn Workspace identity is incomplete');
  const taskBinding =
    handoff && workspace.source === 'task' && mutationBinding === undefined
      ? taskCreateBinding(deps, context, workspace, approvedGuard)
      : undefined;
  const identity = mutationBinding?.rootIdentityDigest ?? taskBinding?.rootIdentityDigest;
  const plan = await prepareStructuredPatch({
    owner: { taskId: context.taskId, turnId: context.turnId },
    rootId: root.rootId,
    workspacePath: root.path,
    ...(identity == null ? {} : { expectedRootIdentityDigest: identity }),
    policyEpoch: deps.policyEpochFor(context.taskId),
    registry: deps.revisions,
    operations: [{ kind: 'add', path: request.path, content: request.content }],
  });
  assertApprovedPatchTarget(plan, approvedGuard, 'add');
  if (taskBinding) await revalidatePathGuard(approvedGuard);
  // The plan awaited filesystem observations. The original operation may now be present.
  verify();
  if (taskBinding) {
    const current = taskCreateBinding(deps, context, workspace, approvedGuard);
    if (
      current.workspaceKey !== taskBinding.workspaceKey ||
      current.rootIdentityDigest !== taskBinding.rootIdentityDigest
    )
      throw new Error('Unconfirmed handoff');
  }
  const issued: EditSagaApplyRequest = {
    id: (deps.newId ?? randomUUID)(),
    taskId: context.taskId,
    turnId: context.turnId,
    operationId: handoff?.operationId ?? (deps.newId ?? randomUUID)(),
    plan,
    ...(mutationBinding === undefined
      ? {}
      : {
          mutationBinding: {
            rootId: root.rootId,
            workspacePath: root.path,
            workspaceKey: mutationBinding.workspaceKey,
            rootIdentityDigest: mutationBinding.rootIdentityDigest,
          },
        }),
    createdAt: (deps.now ?? (() => new Date().toISOString()))(),
  };
  const expected = taskBinding ?? {
    rootId: issued.mutationBinding?.rootId ?? null,
    workspaceKey: issued.mutationBinding?.workspaceKey ?? null,
    rootIdentityDigest: issued.mutationBinding?.rootIdentityDigest ?? null,
  };
  const saga = await deps.apply(issued);
  // A rollback is only meaningful for this exact issuance, just like a commit.
  if (handoff && !matchesIssuedCreate(issued, saga, expected))
    throw new Error('Unconfirmed handoff');
  return {
    rootId: root.rootId,
    path: request.path,
    sagaId: saga.id,
    state: saga.state,
    kind: 'add',
    ...noteOfMasks(deps, context, plan, saga),
    ...(approvedGuard.rootId === root.rootId && matchesCommittedAdd(issued, saga, expected)
      ? { absolutePath: approvedGuard.resolvedPath }
      : {}),
  };
}

function matchesIssuedCreate(
  issued: EditSagaApplyRequest,
  saga: EditSagaSnapshot,
  expected: CreateBinding,
): boolean {
  const { plan } = issued;
  return (
    saga.id === issued.id &&
    saga.taskId === issued.taskId &&
    saga.turnId === issued.turnId &&
    saga.operationId === issued.operationId &&
    saga.planDigest === plan.digest &&
    saga.policyEpoch === plan.policyEpoch &&
    saga.rootId === expected.rootId &&
    saga.workspaceKey === expected.workspaceKey &&
    saga.rootIdentityDigest === expected.rootIdentityDigest
  );
}

// The guard already matched the plan before apply. Only disclose its path for that same add.
function matchesCommittedAdd(
  issued: EditSagaApplyRequest,
  saga: EditSagaSnapshot,
  expected: CreateBinding,
): boolean {
  const target = issued.plan.operations[0];
  const step = saga.steps?.[0];
  return (
    matchesIssuedCreate(issued, saga, expected) &&
    saga.state === 'committed' &&
    saga.recovery === null &&
    saga.steps?.length === 1 &&
    step?.state === 'effect_observed' &&
    target?.kind === 'add' &&
    step.operation.kind === 'add' &&
    step.operation.path === target.path &&
    step.operation.canonicalPath === target.canonicalPath &&
    step.operation.postHash === target.postHash
  );
}

export async function executeWorkspaceCreateDirectory(
  input: unknown,
  context: WorkspacePatchContext,
  deps: WorkspacePatchDeps,
  approvedGuard: PathGuard,
  boundary?: PreparedWorkspaceBoundary,
): Promise<{ rootId: string; path: string; sagaId: string; state: string; kind: 'mkdir' }> {
  const request = parseCreateDirectoryInput(input);
  const workspace = boundary?.workspace ?? deps.turnWorkspaceSetFor(context.taskId, context.turnId);
  if (workspace === null)
    throw new Error('create_directory requires a sealed Turn Workspace snapshot');
  if (workspace.roots.length === 0)
    throw new Error('create_directory requires a selected Workspace');
  const requestedRootId = request.rootId ?? workspace.primaryRootId;
  const root = workspace.roots.find(({ rootId }) => rootId === requestedRootId);
  if (root === undefined) throw new Error('create_directory requires a valid Workspace rootId');
  const mutationBinding =
    boundary?.mutationBinding ??
    (workspace.source === 'project'
      ? deps.turnRootMutationBindingsFor(context.turnId).get(root.rootId)
      : undefined);
  if (workspace.source === 'project' && mutationBinding === undefined)
    throw new Error('create_directory Turn Workspace identity is incomplete');
  const plan = await prepareStructuredPatch({
    owner: { taskId: context.taskId, turnId: context.turnId },
    rootId: root.rootId,
    workspacePath: root.path,
    ...(mutationBinding === undefined
      ? {}
      : { expectedRootIdentityDigest: mutationBinding.rootIdentityDigest }),
    policyEpoch: deps.policyEpochFor(context.taskId),
    registry: deps.revisions,
    operations: [{ kind: 'mkdir', path: request.path }],
  });
  assertApprovedPatchTarget(plan, approvedGuard, 'mkdir');
  const saga = await deps.apply({
    id: (deps.newId ?? randomUUID)(),
    taskId: context.taskId,
    turnId: context.turnId,
    operationId: (deps.newId ?? randomUUID)(),
    plan,
    ...(mutationBinding === undefined
      ? {}
      : {
          mutationBinding: {
            rootId: root.rootId,
            workspacePath: root.path,
            workspaceKey: mutationBinding.workspaceKey,
            rootIdentityDigest: mutationBinding.rootIdentityDigest,
          },
        }),
    createdAt: (deps.now ?? (() => new Date().toISOString()))(),
  });
  return {
    rootId: root.rootId,
    path: request.path,
    sagaId: saga.id,
    state: saga.state,
    kind: 'mkdir',
  };
}

function assertApprovedPatchTarget(
  plan: Awaited<ReturnType<typeof prepareStructuredPatch>>,
  guard: PathGuard,
  kind: 'add' | 'mkdir' | 'update',
): void {
  const operation = plan.operations[0];
  if (
    !isIssuedPathGuard(guard) ||
    operation === undefined ||
    operation.kind !== kind ||
    operation.canonicalPath !== guard.resolvedPath ||
    operation.path !== guard.originalTargetPath ||
    guard.operation !== 'write' ||
    (kind === 'add' || kind === 'mkdir'
      ? guard.targetIdentity !== null
      : guard.targetIdentity?.kind !== 'file' ||
        operation.preRevision?.identityDigest !== fileRevisionIdentityDigest(guard.targetIdentity))
  )
    throw new Error('Workspace mutation target changed after authorization');
}

function parseCreateDirectoryInput(input: unknown): { rootId?: string; path: string } {
  if (typeof input !== 'object' || input === null || Array.isArray(input))
    throw new Error('create_directory requires an object');
  const { rootId, path } = input as { rootId?: unknown; path?: unknown };
  if (rootId !== undefined && (typeof rootId !== 'string' || rootId.length === 0))
    throw new Error('create_directory rootId must be a non-empty string');
  if (typeof path !== 'string' || path.length === 0)
    throw new Error('create_directory requires a path');
  return { ...(typeof rootId === 'string' ? { rootId } : {}), path };
}

function parseInput(input: unknown): {
  rootId?: string;
  path: string;
  edits: { oldText: string; newText: string }[];
} {
  if (typeof input !== 'object' || input === null)
    throw new Error('apply_patch requires an object');
  const { rootId, path, edits } = input as {
    rootId?: unknown;
    path?: unknown;
    edits?: unknown;
  };
  if (rootId !== undefined && (typeof rootId !== 'string' || rootId.length === 0))
    throw new Error('apply_patch rootId must be a non-empty string');
  if (typeof path !== 'string' || path.length === 0) throw new Error('apply_patch requires a path');
  if (!Array.isArray(edits) || edits.length === 0)
    throw new Error('apply_patch requires at least one edit');
  return {
    ...(typeof rootId === 'string' ? { rootId } : {}),
    path,
    edits: edits.map((edit) => {
      if (typeof edit !== 'object' || edit === null) throw new Error('Each edit must be an object');
      const { oldText, newText } = edit as { oldText?: unknown; newText?: unknown };
      if (typeof oldText !== 'string' || typeof newText !== 'string')
        throw new Error('Each edit needs a string oldText and newText');
      return { oldText, newText };
    }),
  };
}

export function parseBatchInput(input: unknown): {
  rootId?: string;
  operations: StructuredPatchOperation[];
} {
  if (typeof input !== 'object' || input === null || Array.isArray(input))
    throw new Error('apply_patch requires an object');
  const record = input as Record<string, unknown>;
  if (
    record['rootId'] !== undefined &&
    (typeof record['rootId'] !== 'string' || record['rootId'].length === 0)
  )
    throw new Error('apply_patch rootId must be a non-empty string');
  if (
    !Array.isArray(record['operations']) ||
    record['operations'].length < 1 ||
    record['operations'].length > 100
  )
    throw new Error('apply_patch operations must contain 1 to 100 items');
  const operations = record['operations'].map((candidate): StructuredPatchOperation => {
    if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate))
      throw new Error('apply_patch operation must be an object');
    const operation = candidate as Record<string, unknown>;
    if (typeof operation['path'] !== 'string' || operation['path'].length === 0)
      throw new Error('apply_patch operation requires a path');
    if (operation['kind'] === 'add') {
      if (typeof operation['content'] !== 'string') throw new Error('add requires content');
      return { kind: 'add', path: operation['path'], content: operation['content'] };
    }
    if (operation['kind'] === 'mkdir') return { kind: 'mkdir', path: operation['path'] };
    const revision = parseRevision(operation['revision']);
    if (operation['kind'] === 'delete')
      return { kind: 'delete', path: operation['path'], revision };
    if (operation['kind'] === 'rename') {
      if (typeof operation['destination'] !== 'string' || operation['destination'].length === 0)
        throw new Error('rename requires destination');
      return {
        kind: 'rename',
        path: operation['path'],
        destination: operation['destination'],
        revision,
      };
    }
    if (
      operation['kind'] !== 'update' ||
      !Array.isArray(operation['edits']) ||
      operation['edits'].length === 0
    )
      throw new Error('update requires edits');
    return {
      kind: 'update',
      path: operation['path'],
      revision,
      edits: operation['edits'].map((edit) => {
        if (typeof edit !== 'object' || edit === null) throw new Error('invalid update edit');
        const value = edit as Record<string, unknown>;
        if (typeof value['oldText'] !== 'string' || typeof value['newText'] !== 'string')
          throw new Error('update edits require oldText and newText');
        return { oldText: value['oldText'], newText: value['newText'] };
      }),
    };
  });
  return {
    ...(typeof record['rootId'] === 'string' ? { rootId: record['rootId'] } : {}),
    operations,
  };
}

function parseRevision(value: unknown): FileRevisionReference {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('existing-file operations require a revision');
  const revision = value as Record<string, unknown>;
  if (
    revision['version'] !== 1 ||
    typeof revision['tokenId'] !== 'string' ||
    revision['tokenId'].length === 0
  )
    throw new Error('invalid file revision');
  return { version: 1, tokenId: revision['tokenId'] };
}

function parseCreateFileInput(input: unknown): { rootId?: string; path: string; content: string } {
  if (typeof input !== 'object' || input === null || Array.isArray(input))
    throw new Error('create_file requires an object');
  const { rootId, path, content } = input as {
    rootId?: unknown;
    path?: unknown;
    content?: unknown;
  };
  if (rootId !== undefined && (typeof rootId !== 'string' || rootId.length === 0))
    throw new Error('create_file rootId must be a non-empty string');
  if (typeof path !== 'string' || path.length === 0) throw new Error('create_file requires a path');
  if (typeof content !== 'string') throw new Error('create_file requires string content');
  return { ...(typeof rootId === 'string' ? { rootId } : {}), path, content };
}
