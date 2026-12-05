import type { EventId } from "../../types";
import {
  PlaceholderPhysicalSlice,
  type PlaceholderDeleteResult,
  type PlaceholderLogicalSegment,
  type PlaceholderRange,
} from "./segmented-placeholder";

/**
 * Flat run-length prepare/effect state for ordinary multi-unit records.
 *
 * Semantically mirrors {@link SegmentedPlaceholderState}: prepare-visible iff
 * cover === 0; effect visibility is monotonic. Segments are stored as parallel
 * numeric arrays so small segment counts stay cache-friendly without a treap.
 */
export class CompactOrdinaryVisibilityState<Owner extends object> {
  private readonly starts: number[] = [0];
  private readonly ends: number[] = [];
  private readonly covers: number[] = [0];
  private readonly effectVisible: boolean[] = [true];
  private readonly segmentIds: EventId[] = [];
  private slices: PlaceholderPhysicalSlice<Owner>[] = [];
  private structuralOperationCount = 0;
  private nextSegmentSerial: number;

  private contentLength: number;

  constructor(
    length: number,
    initialSegmentId: EventId,
    private readonly allocateSegmentId: () => EventId,
  ) {
    if (!Number.isSafeInteger(length) || length <= 0) {
      throw new Error(`Invalid compact visibility length ${length}`);
    }
    this.contentLength = length;
    this.ends.push(length);
    this.segmentIds.push(initialSegmentId);
    this.nextSegmentSerial = 1;
  }

  get length(): number {
    return this.contentLength;
  }

  /**
   * Grow the logical content span when a typed-run extension appends units.
   * New units start prepare-visible and effect-visible.
   */
  extendContentLength(additionalLength: number): void {
    if (!Number.isSafeInteger(additionalLength) || additionalLength <= 0) {
      throw new Error(`Invalid compact extension length ${additionalLength}`);
    }
    const oldLength = this.contentLength;
    const last = this.covers.length - 1;
    if (this.covers[last] === 0 && this.effectVisible[last] === true) {
      this.ends[last] = oldLength + additionalLength;
      this.structuralOperationCount++;
    } else {
      this.starts.push(oldLength);
      this.ends.push(oldLength + additionalLength);
      this.covers.push(0);
      this.effectVisible.push(true);
      this.segmentIds.push(this.allocateSegmentId());
      this.structuralOperationCount++;
    }
    this.contentLength = oldLength + additionalLength;
    for (const slice of this.slices) {
      if (slice.end === oldLength) {
        slice.setEnd(this.contentLength);
        this.refreshSlice(slice);
      }
    }
  }

  get prepareLength(): number {
    return this.prepareLengthInRange(0, this.length);
  }

  get effectLength(): number {
    return this.effectLengthInRange(0, this.length);
  }

  get logicalSegmentCount(): number {
    return this.covers.length;
  }

  get physicalSliceCount(): number {
    return this.slices.length;
  }

  getStructuralOperationCount(): number {
    return this.structuralOperationCount;
  }

  restoreStructuralOperationCount(count: number): void {
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new Error(`Invalid structural operation count ${count}`);
    }
    this.structuralOperationCount = count;
  }

  createInitialPhysicalSlice(): PlaceholderPhysicalSlice<Owner> {
    if (this.slices.length !== 0) {
      throw new Error("Initial compact visibility slice already exists");
    }
    const slice = new PlaceholderPhysicalSlice<Owner>(this, 0, this.length);
    this.refreshSlice(slice);
    this.slices.push(slice);
    return slice;
  }

  registerPhysicalSlice(
    start: number,
    end: number,
  ): PlaceholderPhysicalSlice<Owner> {
    this.assertRange(start, end);
    const slice = new PlaceholderPhysicalSlice<Owner>(this, start, end);
    this.refreshSlice(slice);
    this.slices.push(slice);
    this.slices.sort((left, right) => left.start - right.start);
    return slice;
  }

  splitPhysicalSlice(
    slice: PlaceholderPhysicalSlice<Owner>,
    localOffset: number,
  ): PlaceholderPhysicalSlice<Owner> {
    this.assertOwnedSlice(slice);
    if (
      !Number.isSafeInteger(localOffset) ||
      localOffset <= 0 ||
      localOffset >= slice.length
    ) {
      throw new Error(
        `Invalid physical compact split ${localOffset} for length ${slice.length}`,
      );
    }
    this.ensureBoundary(slice.start + localOffset);
    const oldEnd = slice.end;
    slice.setEnd(slice.start + localOffset);
    this.refreshSlice(slice);
    const right = new PlaceholderPhysicalSlice<Owner>(this, slice.end, oldEnd);
    this.refreshSlice(right);
    this.slices.push(right);
    this.slices.sort((left, rightSlice) => left.start - rightSlice.start);
    return right;
  }

  segmentIdAtBoundary(offset: number): EventId {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= this.length) {
      throw new Error(`Invalid compact visibility boundary ${offset}`);
    }
    this.ensureBoundary(offset);
    const index = this.segmentIndexAt(offset);
    return this.segmentIds[index]!;
  }

  prepareLengthInRange(start: number, end: number): number {
    this.assertRangeAllowEmpty(start, end);
    let total = 0;
    this.forEachSegment(start, end, (segStart, segEnd, cover) => {
      if (cover === 0) {
        total += segEnd - segStart;
      }
      return true;
    });
    return total;
  }

  effectLengthInRange(start: number, end: number): number {
    this.assertRangeAllowEmpty(start, end);
    let total = 0;
    this.forEachSegment(start, end, (segStart, segEnd, _cover, effect) => {
      if (effect) {
        total += segEnd - segStart;
      }
      return true;
    });
    return total;
  }

  contentOffsetAtPrepareRank(
    slice: PlaceholderPhysicalSlice<Owner>,
    rank: number,
  ): number {
    this.assertOwnedSlice(slice);
    if (
      !Number.isSafeInteger(rank) ||
      rank < 0 ||
      rank >= slice.prepareLength
    ) {
      throw new Error(
        `Invalid prepare rank ${rank} for compact slice width ${slice.prepareLength}`,
      );
    }
    let remaining = rank;
    let absolute = -1;
    this.forEachSegment(slice.start, slice.end, (segStart, segEnd, cover) => {
      if (cover !== 0) {
        return true;
      }
      const width = segEnd - segStart;
      if (remaining < width) {
        absolute = segStart + remaining;
        return false;
      }
      remaining -= width;
      return true;
    });
    if (absolute < 0) {
      throw new Error("Prepare rank escaped its compact physical slice");
    }
    return absolute - slice.start;
  }

  collectPrepareVisibleRanges(
    start: number,
    end: number,
    maxLength: number,
  ): ReadonlyArray<PlaceholderRange> {
    this.assertRangeAllowEmpty(start, end);
    if (!Number.isSafeInteger(maxLength) || maxLength < 0) {
      throw new Error(`Invalid maximum visible length ${maxLength}`);
    }
    if (start === end || maxLength === 0) {
      return [];
    }
    const ranges: PlaceholderRange[] = [];
    let remaining = maxLength;
    this.forEachSegment(start, end, (segStart, segEnd, cover) => {
      if (remaining === 0 || cover !== 0) {
        return remaining > 0;
      }
      const length = Math.min(segEnd - segStart, remaining);
      appendRange(ranges, segStart, segStart + length);
      remaining -= length;
      return remaining > 0;
    });
    return ranges;
  }

  collectEffectVisibleRanges(
    start: number,
    end: number,
  ): ReadonlyArray<PlaceholderRange> {
    this.assertRangeAllowEmpty(start, end);
    const ranges: PlaceholderRange[] = [];
    this.forEachSegment(start, end, (segStart, segEnd, _cover, effect) => {
      if (effect) {
        appendRange(ranges, segStart, segEnd);
      }
      return true;
    });
    return ranges;
  }

  deletePrepareVisible(
    start: number,
    end: number,
    maxLength: number,
  ): PlaceholderDeleteResult<Owner> {
    const ranges = this.collectPrepareVisibleRanges(start, end, maxLength);
    let deletedEffectLength = 0;
    for (const range of ranges) {
      deletedEffectLength += this.effectLengthInRange(range.start, range.end);
      this.mutateRange(range.start, range.end, 1, true);
    }
    return {
      ranges,
      deletedEffectLength,
      affectedSlices: this.refreshSlicesForRanges(ranges),
    };
  }

  deletePrepareVisibleUnitInSlice(
    slice: PlaceholderPhysicalSlice<Owner>,
    localOffset: number,
  ): number {
    this.assertOwnedSlice(slice);
    if (
      !Number.isSafeInteger(localOffset) ||
      localOffset < 0 ||
      localOffset >= slice.length
    ) {
      throw new Error(
        `Invalid compact delete offset ${localOffset} for slice length ${slice.length}`,
      );
    }
    const absolute = slice.start + localOffset;
    const index = this.segmentIndexAt(absolute);
    if (this.covers[index] !== 0) {
      throw new Error(`Compact unit ${absolute} is not prepare-visible`);
    }
    const effectDelta = this.effectVisible[index] ? 1 : 0;
    this.mutateRange(absolute, absolute + 1, 1, true);
    slice.adjustCachedLengths(-1, -effectDelta);
    return effectDelta;
  }

  deletePrepareVisibleInSlice(
    slice: PlaceholderPhysicalSlice<Owner>,
    localOffset: number,
    maxLength: number,
  ): PlaceholderDeleteResult<Owner> {
    this.assertOwnedSlice(slice);
    const absoluteStart = slice.start + localOffset;
    const result = this.deletePrepareVisible(
      absoluteStart,
      slice.end,
      maxLength,
    );
    this.refreshSlice(slice);
    return result;
  }

  deletePrepareVisibleUnitsInSlice(
    slice: PlaceholderPhysicalSlice<Owner>,
    localOffset: number,
    count: number,
  ): PlaceholderDeleteResult<Owner> {
    return this.deletePrepareVisibleInSlice(slice, localOffset, count);
  }

  applyDeleteRange(
    start: number,
    end: number,
  ): ReadonlyArray<PlaceholderPhysicalSlice<Owner>> {
    this.assertRange(start, end);
    this.mutateRange(start, end, 1, true);
    return this.refreshSlicesForRanges([{ start, end }]);
  }

  adjustPrepareRange(
    start: number,
    end: number,
    delta: 1 | -1,
  ): ReadonlyArray<PlaceholderPhysicalSlice<Owner>> {
    this.assertRange(start, end);
    this.mutateRange(start, end, delta, false);
    const affected = this.slicesOverlapping(start, end);
    for (const slice of affected) {
      slice.setCachedLengths(
        this.prepareLengthInRange(slice.start, slice.end),
        slice.effectLength,
      );
    }
    return affected;
  }

  slicesOverlapping(
    start: number,
    end: number,
  ): ReadonlyArray<PlaceholderPhysicalSlice<Owner>> {
    this.assertRangeAllowEmpty(start, end);
    if (start === end) {
      return [];
    }
    return this.slices.filter(
      (slice) => slice.start < end && slice.end > start,
    );
  }

  logicalSegmentsInRange(
    start: number,
    end: number,
  ): ReadonlyArray<PlaceholderLogicalSegment> {
    this.assertRangeAllowEmpty(start, end);
    const segments: PlaceholderLogicalSegment[] = [];
    this.forEachSegment(start, end, (segStart, segEnd, cover, effect, id) => {
      segments.push({
        id,
        start: segStart,
        end: segEnd,
        prepareState: cover + 1,
        everDeleted: !effect,
      });
      return true;
    });
    return segments;
  }

  materializeLogicalRangeBoundaries(start: number, end: number): void {
    this.assertRangeAllowEmpty(start, end);
    if (start !== end) {
      this.ensureBoundary(start);
      this.ensureBoundary(end);
    }
  }

  /** Snapshot helper used by Phase 6 diagnostics. */
  segmentCountDistribution(): {
    readonly count: number;
    readonly lengths: ReadonlyArray<number>;
  } {
    return {
      count: this.covers.length,
      lengths: this.covers.map(
        (_, index) => this.ends[index]! - this.starts[index]!,
      ),
    };
  }

  private mutateRange(
    start: number,
    end: number,
    coverDelta: number,
    hideEffect: boolean,
  ): void {
    this.assertRange(start, end);
    this.ensureBoundary(start);
    this.ensureBoundary(end);
    const begin = this.segmentIndexAt(start);
    const last = this.segmentIndexAt(end - 1);
    for (let index = begin; index <= last; index++) {
      this.structuralOperationCount++;
      const nextCover = this.covers[index]! + coverDelta;
      if (nextCover < 0) {
        throw new Error(
          `Compact prepare coverage would become negative in [${start}, ${end})`,
        );
      }
      this.covers[index] = nextCover;
      if (hideEffect) {
        this.effectVisible[index] = false;
      }
    }
    this.coalesceAround(begin, last);
  }

  private coalesceAround(begin: number, last: number): void {
    let index = Math.max(0, begin - 1);
    // `last` is a pre-mutation upper bound; shrink it as merges remove entries.
    let endIndex = Math.min(this.covers.length - 1, Math.max(begin, last) + 1);
    while (index < endIndex && index + 1 < this.covers.length) {
      if (
        this.covers[index] === this.covers[index + 1] &&
        this.effectVisible[index] === this.effectVisible[index + 1]
      ) {
        this.ends[index] = this.ends[index + 1]!;
        this.starts.splice(index + 1, 1);
        this.ends.splice(index + 1, 1);
        this.covers.splice(index + 1, 1);
        this.effectVisible.splice(index + 1, 1);
        this.segmentIds.splice(index + 1, 1);
        this.structuralOperationCount++;
        endIndex = Math.min(endIndex, this.covers.length - 1);
        continue;
      }
      index++;
    }
  }

  private ensureBoundary(offset: number): void {
    if (offset === 0 || offset === this.length) {
      return;
    }
    const index = this.segmentIndexAt(offset);
    if (this.starts[index] === offset) {
      return;
    }
    const end = this.ends[index]!;
    const cover = this.covers[index]!;
    const effect = this.effectVisible[index]!;
    const rightId = this.allocateSegmentId();
    this.ends[index] = offset;
    this.starts.splice(index + 1, 0, offset);
    this.ends.splice(index + 1, 0, end);
    this.covers.splice(index + 1, 0, cover);
    this.effectVisible.splice(index + 1, 0, effect);
    this.segmentIds.splice(index + 1, 0, rightId);
    this.structuralOperationCount++;
    void this.nextSegmentSerial;
  }

  private segmentIndexAt(offset: number): number {
    // Binary search over starts.
    let low = 0;
    let high = this.starts.length - 1;
    while (low <= high) {
      this.structuralOperationCount++;
      const mid = (low + high) >> 1;
      const start = this.starts[mid]!;
      const end = this.ends[mid]!;
      if (offset < start) {
        high = mid - 1;
      } else if (offset >= end) {
        low = mid + 1;
      } else {
        return mid;
      }
    }
    throw new Error(`Compact visibility offset ${offset} out of range`);
  }

  private forEachSegment(
    start: number,
    end: number,
    visit: (
      segStart: number,
      segEnd: number,
      cover: number,
      effect: boolean,
      id: EventId,
    ) => boolean,
  ): void {
    if (start === end) {
      return;
    }
    let index = this.segmentIndexAt(start);
    while (index < this.covers.length) {
      const segStart = Math.max(this.starts[index]!, start);
      const segEnd = Math.min(this.ends[index]!, end);
      if (segStart >= end) {
        break;
      }
      const keepGoing = visit(
        segStart,
        segEnd,
        this.covers[index]!,
        this.effectVisible[index]!,
        this.segmentIds[index]!,
      );
      if (!keepGoing || this.ends[index]! >= end) {
        break;
      }
      index++;
    }
  }

  private refreshSlicesForRanges(
    ranges: ReadonlyArray<PlaceholderRange>,
  ): PlaceholderPhysicalSlice<Owner>[] {
    const affected = new Set<PlaceholderPhysicalSlice<Owner>>();
    for (const range of ranges) {
      for (const slice of this.slicesOverlapping(range.start, range.end)) {
        affected.add(slice);
      }
    }
    for (const slice of affected) {
      this.refreshSlice(slice);
    }
    return [...affected];
  }

  private refreshSlice(slice: PlaceholderPhysicalSlice<Owner>): void {
    slice.setCachedLengths(
      this.prepareLengthInRange(slice.start, slice.end),
      this.effectLengthInRange(slice.start, slice.end),
    );
  }

  private assertOwnedSlice(slice: PlaceholderPhysicalSlice<Owner>): void {
    if (!this.slices.includes(slice) || slice.state !== this) {
      throw new Error("Compact visibility slice is not owned by this state");
    }
  }

  private assertRange(start: number, end: number): void {
    this.assertRangeAllowEmpty(start, end);
    if (start === end) {
      throw new Error(`Empty compact visibility range [${start}, ${end})`);
    }
  }

  private assertRangeAllowEmpty(start: number, end: number): void {
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      end < start ||
      end > this.length
    ) {
      throw new Error(
        `Invalid compact visibility range [${start}, ${end}) for length ${this.length}`,
      );
    }
  }
}

const appendRange = (
  ranges: PlaceholderRange[],
  start: number,
  end: number,
): void => {
  const previous = ranges.at(-1);
  if (previous !== undefined && previous.end === start) {
    ranges[ranges.length - 1] = { start: previous.start, end };
    return;
  }
  ranges.push({ start, end });
};
