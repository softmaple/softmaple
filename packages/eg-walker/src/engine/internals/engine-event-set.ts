/**
 * Local versions of the events a replay engine has integrated, in the order
 * it integrated them.
 *
 * Membership is asked once or more for every event of every retreat and
 * advance. The events of a retained engine are the events after a critical
 * cut, which are one contiguous run of insertion ranks, and a receive appends
 * the next ones, so membership is a range check. A set of local versions is
 * built only for an engine whose events are not contiguous.
 */
export class EngineEventSet {
  /** The events in the order they were added. */
  readonly order: number[] = [];
  private min = Number.POSITIVE_INFINITY;
  private contiguousMax = -1;
  private sparse: Set<number> | null = null;

  get size(): number {
    return this.order.length;
  }

  clear(): void {
    this.order.length = 0;
    this.min = Number.POSITIVE_INFINITY;
    this.contiguousMax = -1;
    this.sparse?.clear();
  }

  /** Add an event the set does not hold yet. */
  push(localVersion: number): void {
    this.order.push(localVersion);
    if (this.order.length === 1) {
      this.min = localVersion;
      this.contiguousMax = localVersion;
      return;
    }
    if (localVersion === this.contiguousMax + 1) {
      this.contiguousMax = localVersion;
      const sparse = this.sparse;
      if (sparse !== null && sparse.size > 0) {
        while (sparse.delete(this.contiguousMax + 1)) {
          this.contiguousMax++;
        }
      }
      return;
    }
    if (localVersion === this.min - 1) {
      this.min = localVersion;
      const sparse = this.sparse;
      if (sparse !== null && sparse.size > 0) {
        while (sparse.delete(this.min - 1)) {
          this.min--;
        }
      }
      return;
    }
    (this.sparse ??= new Set()).add(localVersion);
  }

  has(localVersion: number): boolean {
    if (localVersion >= this.min && localVersion <= this.contiguousMax) {
      return true;
    }
    return this.sparse !== null && this.sparse.has(localVersion);
  }

  /**
   * Whether every local version in `[start, end)` belongs to this engine.
   * Contiguous retained engines answer in O(1); sparse engines fall back to
   * per-version membership.
   */
  coversRange(start: number, end: number): boolean {
    if (end <= start) {
      return true;
    }
    if (this.order.length === 0) {
      return false;
    }
    if (start >= this.min && end - 1 <= this.contiguousMax) {
      return true;
    }
    for (let localVersion = start; localVersion < end; localVersion++) {
      if (!this.has(localVersion)) {
        return false;
      }
    }
    return true;
  }
}
