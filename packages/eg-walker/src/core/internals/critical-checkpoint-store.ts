import type { CriticalVersionAnalyzer } from "../../engine/critical-version";
import type { ReplayCheckpoint } from "../../engine/partial-replay";
import type { EventGraph } from "../../graph/event-graph";
import type { EventId, Version } from "../../types";
import { PersistentUtf16Rope } from "../../text/persistent-utf16-rope";

export const MAX_RETAINED_CHECKPOINTS = 32;

/**
 * Event counts at which a cold replay records checkpoints behind its dense
 * trailing window, in ascending order and below `limit`.
 *
 * A cold replay records the last {@link MAX_RETAINED_CHECKPOINTS} critical
 * sections. In a mostly sequential history those cover only the last few
 * dozen events, so an older divergence found no checkpoint and replayed the
 * whole history. Depths double from twice the window, the spacing
 * {@link thinCheckpoints} keeps during incremental editing: a divergence at
 * depth `d` finds a checkpoint at most about `2d` events back. Thinning then
 * trims the dense window, not these cuts, back to the retention limit.
 */
export const coldReplayLadderEventCounts = (
  eventCount: number,
  limit: number,
): number[] => {
  const cuts: number[] = [];
  for (
    let depth = 2 * MAX_RETAINED_CHECKPOINTS;
    depth < eventCount;
    depth *= 2
  ) {
    const cut = eventCount - depth;
    if (cut < limit) {
      cuts.push(cut);
    }
  }
  return cuts.reverse();
};

export type CriticalCheckpoint = ReplayCheckpoint & {
  readonly textBuffer: PersistentUtf16Rope;
  /**
   * Number of events present when this checkpoint was captured.
   *
   * Runtime checkpoints are captured only after the replay planner has proven
   * that the version's ancestor closure is exactly this insertion prefix.
   * Later criticality checks can therefore inspect only events added after the
   * cut instead of expanding the checkpoint's full ancestor closure.
   */
  readonly eventCount: number;
  /** Runtime-only cursor; omitted from native and portable persistence. */
  readonly criticalityValidation?: {
    readonly validatedEventCount: number;
    readonly invalid: boolean;
    readonly requiresFullValidation: boolean;
  };
};

export interface CriticalCheckpointSnapshot {
  readonly version: ReadonlyArray<EventId>;
  readonly text: string;
  readonly eventCount: number;
}

export interface CriticalCheckpointStoreSnapshot {
  readonly checkpoints: ReadonlyArray<CriticalCheckpoint>;
  readonly hits: number;
  readonly misses: number;
}

class SingletonCriticalCheckpoint {
  private cachedVersion: Version | null;

  constructor(
    readonly soleEventId: EventId,
    readonly textBuffer: PersistentUtf16Rope,
    readonly eventCount: number,
    readonly validatedEventCount: number,
    readonly invalid: boolean,
    readonly requiresFullValidation: boolean,
    cachedVersion: Version | null,
  ) {
    this.cachedVersion = cachedVersion;
  }

  get version(): Version {
    if (this.cachedVersion === null) {
      const set = new Set<EventId>();
      set.add(this.soleEventId);
      this.cachedVersion = set;
    }
    return this.cachedVersion;
  }

  get criticalityValidation(): NonNullable<
    CriticalCheckpoint["criticalityValidation"]
  > {
    return {
      validatedEventCount: this.validatedEventCount,
      invalid: this.invalid,
      requiresFullValidation: this.requiresFullValidation,
    };
  }

  withValidation(
    validation: NonNullable<CriticalCheckpoint["criticalityValidation"]>,
  ): SingletonCriticalCheckpoint {
    return new SingletonCriticalCheckpoint(
      this.soleEventId,
      this.textBuffer,
      this.eventCount,
      validation.validatedEventCount,
      validation.invalid,
      validation.requiresFullValidation,
      this.cachedVersion,
    );
  }
}

export class CriticalCheckpointStore {
  private checkpoints: CriticalCheckpoint[] = [];
  private readonly eventCounts = new Float64Array(MAX_RETAINED_CHECKPOINTS);
  private shared = false;
  private hitCount = 0;
  private missCount = 0;

  constructor(private readonly analyzer: CriticalVersionAnalyzer) {}

  get count(): number {
    return this.checkpoints.length;
  }

  /**
   * Cumulative count of {@link pickFor} calls that returned a usable
   * checkpoint (i.e. a previously-recorded critical version dominated the
   * graph's current frontier). Paired with {@link misses} to give benches
   * a direct signal for partial-replay coverage on a given trace.
   */
  get hits(): number {
    return this.hitCount;
  }

  /**
   * Cumulative count of {@link pickFor} calls that returned `null`,
   * forcing the caller (today: `EgWalkerReplica.advanceWithEvent`) into a
   * full replay because no retained checkpoint dominated the divergence.
   */
  get misses(): number {
    return this.missCount;
  }

  get uniqueTextBytes(): number {
    const seen = new Set<object>();
    return this.checkpoints.reduce(
      (bytes, checkpoint) =>
        bytes + checkpoint.textBuffer.collectUniqueLeafBytes(seen),
      0,
    );
  }

  snapshotForTransaction(): CriticalCheckpointStoreSnapshot {
    this.shared = true;
    return {
      checkpoints: this.checkpoints,
      hits: this.hitCount,
      misses: this.missCount,
    };
  }

  restoreTransaction(snapshot: CriticalCheckpointStoreSnapshot): void {
    this.checkpoints = snapshot.checkpoints as CriticalCheckpoint[];
    this.shared = true;
    this.syncEventCounts();
    this.hitCount = snapshot.hits;
    this.missCount = snapshot.misses;
  }

  toSnapshot(): ReadonlyArray<CriticalCheckpointSnapshot> {
    return this.checkpoints.map((checkpoint) => ({
      version:
        checkpoint instanceof SingletonCriticalCheckpoint
          ? [checkpoint.soleEventId]
          : Array.from(checkpoint.version),
      text: checkpoint.textBuffer.toString(),
      eventCount: checkpoint.eventCount,
    }));
  }

  restore(checkpoints: ReadonlyArray<CriticalCheckpointSnapshot>): void {
    this.checkpoints = checkpoints
      .slice(-MAX_RETAINED_CHECKPOINTS)
      .map((checkpoint) => {
        const version = new Set(checkpoint.version);
        return {
          version,
          textBuffer: PersistentUtf16Rope.from(checkpoint.text),
          eventCount: checkpoint.eventCount,
          criticalityValidation: {
            validatedEventCount: checkpoint.eventCount,
            invalid: false,
            requiresFullValidation: true,
          },
        };
      });
    this.shared = false;
    this.syncEventCounts();
    this.hitCount = 0;
    this.missCount = 0;
  }

  maybeAdvance(
    graph: EventGraph,
    document: string | PersistentUtf16Rope,
  ): void {
    // Check the width before reading the IDs: a wide frontier is never a
    // checkpoint, and formatting it would cost O(width) per received event.
    if (graph.getFrontierSize() !== 1) {
      return;
    }
    // A finite DAG with exactly one frontier has every event causally before
    // that frontier. The singleton frontier is therefore critical by
    // definition, so avoid the analyzer's full ancestor expansion on the
    // sequential hot path.
    this.recordSingleton(
      graph.getSoleFrontierId(),
      typeof document === "string"
        ? PersistentUtf16Rope.from(document)
        : document,
      graph.getEventCount(),
    );
  }

  /**
   * Fast path for recording a singleton critical frontier without materializing
   * a `Set` until a caller reads `.version`.
   */
  recordSingleton(
    eventId: EventId,
    document: PersistentUtf16Rope,
    eventCount: number,
  ): void {
    const checkpoints = this.checkpoints;
    const len = checkpoints.length;
    if (len > 0) {
      const last = checkpoints[len - 1]!;
      if (
        last.eventCount === eventCount &&
        (last instanceof SingletonCriticalCheckpoint
          ? last.soleEventId === eventId
          : last.version.size === 1 && last.version.has(eventId))
      ) {
        return;
      }
    }
    this.append(
      new SingletonCriticalCheckpoint(
        eventId,
        document,
        eventCount,
        eventCount,
        false,
        false,
        null,
      ),
    );
  }

  /**
   * Record a frontier already proven critical by the replay planner.
   *
   * Unlike {@link maybeAdvance}, this accepts multi-tip frontiers. During a
   * full replay the planner can prove that every remaining event descends
   * from the complete frontier, so retaining its shared rope root is a safe
   * Section 3.5 checkpoint without re-running graph-wide critical analysis.
   */
  record(
    version: Version,
    document: string | PersistentUtf16Rope,
    eventCount: number,
    validatedEventCount: number = eventCount,
  ): CriticalCheckpoint {
    if (
      !Number.isSafeInteger(validatedEventCount) ||
      validatedEventCount < eventCount
    ) {
      throw new Error(
        `Checkpoint validation cursor ${validatedEventCount} precedes cut ${eventCount}`,
      );
    }
    const last = this.checkpoints[this.checkpoints.length - 1];
    if (last && versionsEqual(last.version, version)) {
      const validation = last.criticalityValidation;
      if (
        validation !== undefined &&
        !validation.invalid &&
        !validation.requiresFullValidation
      ) {
        return this.updateValidation(last, {
          ...validation,
          validatedEventCount: Math.max(
            validation.validatedEventCount,
            validatedEventCount,
          ),
        });
      }
      return last;
    }
    const checkpoint: CriticalCheckpoint = {
      version: new Set(version),
      textBuffer:
        typeof document === "string"
          ? PersistentUtf16Rope.from(document)
          : document,
      eventCount,
      criticalityValidation: {
        validatedEventCount,
        invalid: false,
        requiresFullValidation: false,
      },
    };
    this.append(checkpoint);
    return checkpoint;
  }

  /**
   * Record the cut a partial replay rebuilt its state from.
   *
   * A partial replay starts at the newest checkpoint that is still critical
   * and finds the newest critical cut before the divergence, which can lie
   * far past that checkpoint. The next event on the same divergence needs
   * the same cut, and without it would walk that gap again. The cut can be
   * older than checkpoints recorded since, so it is inserted in event-count
   * order.
   */
  recordReplayBase(
    version: Version,
    document: PersistentUtf16Rope,
    eventCount: number,
    validatedEventCount: number,
  ): void {
    const checkpoints = this.checkpoints;
    const index = checkpoints.findIndex(
      (checkpoint) => checkpoint.eventCount >= eventCount,
    );
    if (index !== -1 && checkpoints[index]!.eventCount === eventCount) {
      return;
    }
    const checkpoint: CriticalCheckpoint = {
      version: new Set(version),
      textBuffer: document,
      eventCount,
      criticalityValidation: {
        validatedEventCount,
        invalid: false,
        requiresFullValidation: false,
      },
    };
    const next =
      index === -1
        ? [...checkpoints, checkpoint]
        : [
            ...checkpoints.slice(0, index),
            checkpoint,
            ...checkpoints.slice(index),
          ];
    this.checkpoints =
      next.length <= MAX_RETAINED_CHECKPOINTS ? next : thinCheckpoints(next);
    this.shared = false;
    this.syncEventCounts();
  }

  pickFor(graph: EventGraph): CriticalCheckpoint | null {
    let picked: CriticalCheckpoint | null = null;
    for (let i = this.checkpoints.length - 1; i >= 0 && picked === null; i--) {
      const candidate = this.checkpoints[i];
      if (candidate && this.isStillCritical(graph, candidate)) {
        picked = this.checkpoints[i] ?? candidate;
      }
    }
    // A cut that stopped being critical never becomes critical again, so a
    // checkpoint that failed the check would only take a slot of the ladder
    // from a usable one.
    let hasInvalid = false;
    for (let i = 0; i < this.checkpoints.length; i++) {
      const entry = this.checkpoints[i]!;
      const invalid =
        entry instanceof SingletonCriticalCheckpoint
          ? entry.invalid
          : entry.criticalityValidation?.invalid === true;
      if (invalid) {
        hasInvalid = true;
        break;
      }
    }
    if (hasInvalid) {
      this.checkpoints = this.checkpoints.filter((checkpoint) =>
        checkpoint instanceof SingletonCriticalCheckpoint
          ? !checkpoint.invalid
          : checkpoint.criticalityValidation?.invalid !== true,
      );
      this.shared = false;
      this.syncEventCounts();
    }
    if (picked === null) {
      this.missCount++;
    } else {
      this.hitCount++;
    }
    return picked;
  }

  private isStillCritical(
    graph: EventGraph,
    candidate: CriticalCheckpoint,
  ): boolean {
    let validatedEventCount: number;
    let invalid: boolean;
    let requiresFullValidation: boolean;
    if (candidate instanceof SingletonCriticalCheckpoint) {
      validatedEventCount = candidate.validatedEventCount;
      invalid = candidate.invalid;
      requiresFullValidation = candidate.requiresFullValidation;
    } else {
      const validation = candidate.criticalityValidation;
      validatedEventCount =
        validation?.validatedEventCount ?? candidate.eventCount;
      invalid = validation?.invalid ?? false;
      requiresFullValidation = validation?.requiresFullValidation ?? false;
    }
    if (invalid) {
      return false;
    }

    const eventCount = graph.getEventCount();
    const untrusted = requiresFullValidation;
    if (
      untrusted &&
      graph.expandVersion(candidate.version).size !== candidate.eventCount
    ) {
      this.updateValidation(candidate, {
        validatedEventCount,
        invalid: true,
        requiresFullValidation,
      });
      return false;
    }
    if (
      !graph.isInsertionSuffixDominatedBy(
        candidate.version,
        candidate.eventCount,
        validatedEventCount,
      )
    ) {
      // Native input can contain a valid but redundant (non-frontier)
      // version. Preserve compatibility through the general analyzer while
      // keeping every internally recorded canonical frontier on the cursor
      // path.
      if (untrusted && this.analyzer.isCritical(graph, candidate.version)) {
        this.updateValidation(candidate, {
          validatedEventCount: eventCount,
          invalid: false,
          requiresFullValidation,
        });
        return true;
      }
      this.updateValidation(candidate, {
        validatedEventCount,
        invalid: true,
        requiresFullValidation,
      });
      return false;
    }
    this.updateValidation(candidate, {
      validatedEventCount: eventCount,
      invalid: false,
      requiresFullValidation: false,
    });
    return true;
  }

  /** Copy only changed cursors; transaction snapshots share immutable roots. */
  private updateValidation(
    checkpoint: CriticalCheckpoint,
    validation: NonNullable<CriticalCheckpoint["criticalityValidation"]>,
  ): CriticalCheckpoint {
    const updated: CriticalCheckpoint =
      checkpoint instanceof SingletonCriticalCheckpoint
        ? checkpoint.withValidation(validation)
        : { ...checkpoint, criticalityValidation: validation };
    this.ensureWritable();
    const idx = this.checkpoints.indexOf(checkpoint);
    if (idx !== -1) {
      this.checkpoints[idx] = updated;
    }
    return updated;
  }

  private ensureWritable(): void {
    if (this.shared) {
      this.checkpoints = this.checkpoints.slice();
      this.shared = false;
    }
  }

  private syncEventCounts(): void {
    const checkpoints = this.checkpoints;
    const counts = this.eventCounts;
    const len = checkpoints.length;
    for (let i = 0; i < len; i++) {
      counts[i] = checkpoints[i]!.eventCount;
    }
  }

  private append(checkpoint: CriticalCheckpoint): void {
    this.ensureWritable();
    const checkpoints = this.checkpoints;
    const counts = this.eventCounts;
    const len = checkpoints.length;
    const head = checkpoint.eventCount;
    if (len < MAX_RETAINED_CHECKPOINTS) {
      checkpoints.push(checkpoint);
      counts[len] = head;
      return;
    }
    // Thin in place with the same victim selection as `thinCheckpoints`,
    // reading packed event counts and cross-multiplying positive depths to
    // avoid polymorphic property loads and floating-point divisions.
    let victim = 1;
    let bestGap = counts[2]! - counts[0]!;
    let bestDepth = head - counts[1]! + 1;
    const lastInterior = len - 1;
    for (let index = 2; index < lastInterior; index++) {
      const gap = counts[index + 1]! - counts[index - 1]!;
      const depth = head - counts[index]! + 1;
      if (gap * bestDepth < bestGap * depth) {
        bestGap = gap;
        bestDepth = depth;
        victim = index;
      }
    }
    const tailGap = head - counts[lastInterior - 1]!;
    const tailDepth = head - counts[lastInterior]! + 1;
    if (tailGap * bestDepth < bestGap * tailDepth) {
      victim = lastInterior;
    }
    for (let index = victim; index < lastInterior; index++) {
      checkpoints[index] = checkpoints[index + 1]!;
      counts[index] = counts[index + 1]!;
    }
    checkpoints[lastInterior] = checkpoint;
    counts[lastInterior] = head;
  }
}

/**
 * Thin the retained ladder instead of keeping the newest cuts.
 *
 * `maybeAdvance` records one checkpoint per incrementally applied event, so a
 * plain "keep the newest `MAX_RETAINED_CHECKPOINTS`" window collapses into 32
 * consecutive cuts: the store ends up covering ~31 events of history and every
 * divergence reaching further back misses and falls into a full replay.
 *
 * Evict the interior cut whose removal costs least instead. Cost is the gap the
 * removal opens, relative to how far that cut sits behind the head: a wide gap
 * deep in history is cheap, the same gap next to the head is not. Repeated
 * application keeps recent cuts dense while old gaps grow geometrically, so a
 * divergence at depth `d` still finds a checkpoint within a small factor of `d`.
 * The oldest and newest entries are never evicted — they anchor the ladder.
 */
const thinCheckpoints = (
  checkpoints: ReadonlyArray<CriticalCheckpoint>,
): CriticalCheckpoint[] => {
  const last = checkpoints[checkpoints.length - 1];
  if (checkpoints.length < 3 || last === undefined) {
    return checkpoints.slice(checkpoints.length - MAX_RETAINED_CHECKPOINTS);
  }
  const head = last.eventCount;
  let victim = 1;
  let lowestCost = Number.POSITIVE_INFINITY;
  for (let index = 1; index < checkpoints.length - 1; index++) {
    const previous = checkpoints[index - 1];
    const current = checkpoints[index];
    const following = checkpoints[index + 1];
    if (
      previous === undefined ||
      current === undefined ||
      following === undefined
    ) {
      continue;
    }
    const gap = following.eventCount - previous.eventCount;
    const depth = head - current.eventCount + 1;
    const cost = gap / depth;
    if (cost < lowestCost) {
      lowestCost = cost;
      victim = index;
    }
  }
  return checkpoints.filter((_, index) => index !== victim);
};

const versionsEqual = (
  left: ReadonlySet<EventId>,
  right: ReadonlySet<EventId>,
): boolean => {
  if (left.size !== right.size) {
    return false;
  }
  for (const id of left) {
    if (!right.has(id)) {
      return false;
    }
  }
  return true;
};
