import type {
  ContextPreviewInput,
  ContextPreviewResult,
  ProviderExecutionRequest,
} from '@sprint-coder/contracts';
import { estimateTokens } from './context-ledger';
import { openAICompatibleChatCompletionRequest } from './openai-compatible-provider-client';

type Estimate = Extract<ContextPreviewResult, { status: 'estimated' }>;
type Missing = Estimate['missing'][number];
type Category = Exclude<keyof Estimate['breakdown'], 'tools' | 'formatting'>;

export function previewIdentity({
  taskId,
  connectionId,
  modelId,
  generation,
}: ContextPreviewInput) {
  return { taskId, connectionId, modelId, generation };
}

export function previewBudget(
  { contextLimit, outputLimit, separateReservation, desiredOutput }: ContextPreviewInput,
  estimatedInput: number,
  historyUncertain: boolean,
) {
  const remaining =
    contextLimit === null || historyUncertain
      ? null
      : contextLimit - estimatedInput - (separateReservation ?? 0);
  if (
    !Number.isSafeInteger(estimatedInput) ||
    estimatedInput < 0 ||
    (remaining !== null && !Number.isSafeInteger(remaining))
  )
    throw new Error('Invalid estimate');
  const source = (n: number | null) => (n === null ? ('unknown' as const) : ('user' as const));
  return {
    contextLimit,
    outputLimit,
    separateReservation,
    desiredOutput,
    contextSource: source(contextLimit),
    outputSource: source(outputLimit),
    reservationSource: source(separateReservation),
    remaining,
    availableOutput:
      remaining === null || remaining < 0 ? null : Math.min(remaining, outputLimit ?? remaining),
    inputExceeded: remaining !== null && remaining < 0,
    insufficientContext:
      remaining !== null && remaining >= 0 && desiredOutput !== null && remaining < desiredOutput,
    // A known output constraint is independent of the history and context window.
    insufficientOutputLimit:
      outputLimit !== null && desiredOutput !== null && outputLimit < desiredOutput,
  };
}

export function estimateInitialRequest(
  input: ContextPreviewInput,
  providerId: string,
  messages: ProviderExecutionRequest['messages'],
  tools: Readonly<NonNullable<ProviderExecutionRequest['tools']>>,
  categories: readonly Category[],
  omissions: readonly Missing[],
): Estimate {
  if (messages.length !== categories.length) throw new Error('Incomplete message attribution');
  const wire = openAICompatibleChatCompletionRequest(
    {
      executionId: 'preview',
      connectionId: input.connectionId,
      modelId: input.modelId,
      messages,
      ...(tools.length ? { tools: [...tools] } : {}),
    },
    providerId,
  );
  const breakdown = {
    text: 0,
    history: 0,
    system: 0,
    project: 0,
    skills: 0,
    tools: 0,
    formatting: 0,
  };
  const converted = wire.messages;
  if (!Array.isArray(converted) || converted.length !== messages.length)
    throw new Error('Unexpected message conversion');
  for (const [index, category] of categories.entries()) {
    const message = converted[index];
    if (typeof message?.content !== 'string') throw new Error('Unexpected initial message');
    breakdown[category] += estimateTokens(message.content);
    breakdown.formatting += estimateTokens(message.role);
  }
  if (wire.tools !== undefined) breakdown.tools = estimateTokens(JSON.stringify(wire.tools));
  const estimatedInput = Object.values(breakdown).reduce((total, value) => total + value, 0);
  return {
    ...previewIdentity(input),
    status: 'estimated',
    method: 'codepoints-div-3',
    missing: ['template', ...omissions],
    breakdown,
    estimatedInput,
    ...previewBudget(input, estimatedInput, omissions.includes('history')),
  };
}
