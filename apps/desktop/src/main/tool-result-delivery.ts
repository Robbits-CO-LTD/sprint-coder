const deliveries = new WeakMap<object, () => void>();

/** 道具の結果が Agent に渡った時にだけ `delivered` を呼ぶ。上限などで渡らなければ呼ばれない。 */
export function whenToolResultDelivered<T extends object>(result: T, delivered: () => void): T {
  deliveries.set(result, delivered);
  return result;
}

/** 結果を Agent へ渡し終えた所（CLI への返事、Team MCP の返事、API の会話）で 1 回呼ぶ。 */
export function toolResultDelivered(result: unknown): void {
  if (typeof result !== 'object' || result === null) return;
  const delivered = deliveries.get(result);
  deliveries.delete(result);
  delivered?.();
}

/** 先に登録された呼び出しを残したまま、足す。 */
export function alsoWhenToolResultDelivered(result: object, delivered: () => void): void {
  const earlier = deliveries.get(result);
  deliveries.set(result, () => {
    earlier?.();
    delivered();
  });
}
