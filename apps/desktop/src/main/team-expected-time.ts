/** 見込みを過ぎたかを確かめる間隔。数えた分もこの間隔で保存し、開き直しても続きから数える。 */
export const EXPECTED_TIME_CHECK_MS = 30_000;

/**
 * 見込みのある仕事が、実際に動いていた時間を数える。順番待ち・利用制限待ちの間は、担当が動いていないので
 * そもそも始まらない。承認待ちの間は `pause` で止める。知らせるだけで、担当の実行には触らない。
 */
export class ExpectedTimeClock {
  private readonly timer: NodeJS.Timeout;
  private last = performance.now();
  private pauses = 0;

  constructor(private readonly add: (workedMs: number) => void) {
    this.timer = setInterval(() => this.flush(), EXPECTED_TIME_CHECK_MS);
    this.timer.unref?.();
  }

  /** 利用者の承認を待つ間、数えるのを止める。返した関数で続きから数える。 */
  pause(): () => void {
    this.flush();
    this.pauses += 1;
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      this.flush();
      this.pauses -= 1;
    };
  }

  stop(): void {
    clearInterval(this.timer);
    this.flush();
  }

  private flush(): void {
    const now = performance.now();
    const elapsed = now - this.last;
    this.last = now;
    // 間が長く空くのは PC が眠っていた時で、担当も動いていない。どこから眠ったかは分からないので、数えない。
    if (this.pauses > 0 || elapsed <= 0 || elapsed > EXPECTED_TIME_CHECK_MS * 2) return;
    this.add(Math.round(elapsed));
  }
}
