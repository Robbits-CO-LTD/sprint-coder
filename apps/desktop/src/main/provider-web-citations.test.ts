import { describe, expect, it } from 'vitest';
import { matchWebCitations } from './provider-web-citations';

const scope = { taskId: 'task', turnId: 'turn' };
const source = { referenceId: 'r1', url: 'https://example.test/page', quote: '1.5 GB' };
const read = { ...scope, ...source, status: 'succeeded' } as const;
const claim = { ...source, text: 'サイズは1.5 GBです。' };
const answer = { ...scope, finalized: true, citations: [claim], reads: [read] };

describe('matchWebCitations', () => {
  it('keeps reused IDs scoped to the current turn in both replay orders', () => {
    const previous = {
      ...read,
      turnId: 'previous',
      url: 'https://example.test/old',
      quote: '2 GB',
    };
    const oldClaim = {
      referenceId: previous.referenceId,
      url: previous.url,
      quote: previous.quote,
      text: '旧版は2 GBです。',
    };
    for (const reads of [
      [previous, read],
      [read, previous],
    ]) {
      const restored = JSON.parse(
        JSON.stringify({ ...answer, reads, citations: [claim, oldClaim] }),
      );
      expect(matchWebCitations(restored)).toEqual({
        body: [
          { text: claim.text, verified: true },
          { text: oldClaim.text, verified: false },
        ],
        sources: [source],
      });
    }
  });

  it('keeps repeated claims in order and lists the recorded source once', () => {
    const again = { ...claim, text: '再掲 1.5 GB' };
    expect(matchWebCitations({ ...answer, citations: [claim, again] })).toEqual({
      body: [
        { text: claim.text, verified: true },
        { text: again.text, verified: true },
      ],
      sources: [source],
    });
  });

  it.each([
    ['unknown ID', { referenceId: 'r2' }],
    ['unread URL', { url: source.url + '?other' }],
    ['different quote', { quote: '1.5 gb' }],
    ['partial quote', { quote: '1.5' }],
  ] as const)(
    'marks %s unverified beside a verified occurrence, including on reload',
    (_, change) => {
      const other = { ...claim, ...change, text: '別の数値は2 GBです。' };
      const mixed = { ...answer, citations: [other, claim] };
      for (const snapshot of [mixed, JSON.parse(JSON.stringify(mixed))]) {
        expect(matchWebCitations(snapshot)).toEqual({
          body: [
            { text: other.text, verified: false },
            { text: claim.text, verified: true },
          ],
          sources: [source],
        });
        expect(matchWebCitations({ ...snapshot, citations: [other] })).toEqual({
          body: [{ text: other.text, verified: false }],
          sources: [],
        });
      }
    },
  );

  it.each([
    { taskId: 'other' },
    { turnId: 'previous' },
    { status: 'failed' },
    { status: 'pending' },
  ] as const)('rejects an unrelated or unsuccessful read %o', (change) => {
    const snapshot = { ...answer, reads: [{ ...read, ...change }] };
    expect(matchWebCitations(snapshot)).toEqual({
      body: [{ text: claim.text, verified: false }],
      sources: [],
    });
  });

  it('waits for both the final answer and the read history in either arrival order', () => {
    for (const partial of [
      { ...answer, finalized: false },
      { ...answer, reads: [] },
    ]) {
      expect(matchWebCitations(partial)).toEqual({
        body: [{ text: claim.text, verified: false }],
        sources: [],
      });
      expect(matchWebCitations(answer).sources).toEqual([source]);
    }
    expect(matchWebCitations({ ...answer, citations: [] })).toEqual({ body: [], sources: [] });
  });

  it('does not choose between conflicting successful reads for the same ID', () => {
    const other = { ...read, quote: '2 GB' };
    for (const reads of [
      [read, other],
      [other, read, read],
    ]) {
      expect(matchWebCitations({ ...answer, reads })).toEqual({
        body: [{ text: claim.text, verified: false }],
        sources: [],
      });
    }
    expect(matchWebCitations({ ...answer, reads: [read, read] }).sources).toEqual([source]);
  });

  it.each(['referenceId', 'url', 'quote'] as const)('rejects a blank %s on both sides', (key) => {
    expect(
      matchWebCitations({
        ...answer,
        reads: [{ ...read, [key]: ' ' }],
        citations: [{ ...claim, [key]: ' ' }],
      }).sources,
    ).toEqual([]);
  });
});
