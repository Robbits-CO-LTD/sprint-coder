type Turn = { taskId: string; turnId: string };
type Source = { referenceId: string; url: string; quote: string };
type PageRead = Turn & Source & { status: 'pending' | 'failed' | 'succeeded' };

function matchesSource(a: Source, b: Source): boolean {
  return a.url === b.url && a.quote === b.quote;
}

/** Input citations are individual body occurrences, in order. Only Main's reads supply sources. */
export function matchWebCitations({
  taskId,
  turnId,
  finalized,
  citations,
  reads,
}: Turn & {
  finalized: boolean;
  citations: readonly (Source & { text: string })[];
  reads: readonly PageRead[];
}) {
  const recorded = new Map<string, Source | null>();
  if (finalized && taskId.trim() && turnId.trim()) {
    for (const read of reads) {
      if (read.status !== 'succeeded' || read.taskId !== taskId || read.turnId !== turnId) continue;
      const { referenceId, url, quote } = read;
      if (!referenceId.trim() || !url.trim() || !quote.trim()) continue;
      const previous = recorded.get(referenceId);
      // Conflicting records cannot be resolved by replay order.
      if (previous === undefined) recorded.set(referenceId, { referenceId, url, quote });
      else if (previous && !matchesSource(previous, read)) recorded.set(referenceId, null);
    }
  }

  const sources = new Map<string, Source>();
  const body = citations.map((citation) => {
    const source = recorded.get(citation.referenceId);
    const verified = source != null && matchesSource(source, citation);
    if (verified) sources.set(source.referenceId, source);
    return { text: citation.text, verified };
  });
  return { body, sources: [...sources.values()] };
}
