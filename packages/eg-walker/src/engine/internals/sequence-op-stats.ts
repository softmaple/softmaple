/**
 * Fine-grained attribution for {@link IndexedSequence} structural work.
 *
 * Each counted unit is one step previously rolled into
 * `sequenceTreeOperations` / `getStructuralOperationCount()`. Categories are
 * not equal-cost: a leaf-slot compare is cheaper than a leaf split, and a
 * weight-propagate step walks one ancestor edge.
 *
 * Semantics:
 * - `leafLocate`: linear scans of a leaf's item slots (`offsetInLeaf`).
 * - `cursorHit`: `locateInLeaf` resolved via the last-located slot/neighbour.
 * - `cursorMiss`: `locateInLeaf` fell back to a full leaf scan.
 * - `rootToLeaf`: descending an internal edge while finding a leaf by rank.
 * - `ancestorWalk`: walking parents / summing sibling edges for positions.
 * - `neighborLeaf`: finding the next leaf after a given leaf.
 * - `weightRefresh`: `refreshInBatch` entries that apply a nonzero delta.
 * - `weightNoOp`: `refreshInBatch` entries whose cached weights already match.
 * - `weightPropagate`: ancestor/leaf pending-delta applications.
 * - `recordInsert`: record insertion into the tree (including split inserts).
 * - `recordUpdate`: out-of-batch `updateItem` weight rewrites.
 * - `leafSplit`: leaf or internal node splits.
 * - `positionScan`: scanning leaf/internal slots while searching by weight.
 * - `findByRecordIndex`: entries into record-rank leaf descent (diagnostic).
 * - `weightIndexLookup`: entries into prepare/effect/anchor index lookup (diagnostic).
 * - `weightedNeighborScan`: entries into next/prev weighted-position scans (diagnostic).
 */
export const SequenceOpCategory = {
  LeafLocate: "leafLocate",
  CursorHit: "cursorHit",
  CursorMiss: "cursorMiss",
  RootToLeaf: "rootToLeaf",
  AncestorWalk: "ancestorWalk",
  NeighborLeaf: "neighborLeaf",
  WeightRefresh: "weightRefresh",
  WeightNoOp: "weightNoOp",
  WeightPropagate: "weightPropagate",
  RecordInsert: "recordInsert",
  RecordUpdate: "recordUpdate",
  LeafSplit: "leafSplit",
  PositionScan: "positionScan",
  /** Entries into {@link IndexedSequence} rank-by-record-index descent. */
  FindByRecordIndex: "findByRecordIndex",
  /** Entries into weighted prepare/effect/anchor index→position descent. */
  WeightIndexLookup: "weightIndexLookup",
  /** Entries into next/prev weighted-position scans. */
  WeightedNeighborScan: "weightedNeighborScan",
} as const;

export type SequenceOpCategory =
  (typeof SequenceOpCategory)[keyof typeof SequenceOpCategory];

export type SequenceOpStats = {
  readonly [K in SequenceOpCategory]: number;
};

export const emptySequenceOpStats = (): SequenceOpStats => ({
  leafLocate: 0,
  cursorHit: 0,
  cursorMiss: 0,
  rootToLeaf: 0,
  ancestorWalk: 0,
  neighborLeaf: 0,
  weightRefresh: 0,
  weightNoOp: 0,
  weightPropagate: 0,
  recordInsert: 0,
  recordUpdate: 0,
  leafSplit: 0,
  positionScan: 0,
  findByRecordIndex: 0,
  weightIndexLookup: 0,
  weightedNeighborScan: 0,
});

export const addSequenceOpStats = (
  left: SequenceOpStats,
  right: SequenceOpStats,
): SequenceOpStats => ({
  leafLocate: left.leafLocate + right.leafLocate,
  cursorHit: left.cursorHit + right.cursorHit,
  cursorMiss: left.cursorMiss + right.cursorMiss,
  rootToLeaf: left.rootToLeaf + right.rootToLeaf,
  ancestorWalk: left.ancestorWalk + right.ancestorWalk,
  neighborLeaf: left.neighborLeaf + right.neighborLeaf,
  weightRefresh: left.weightRefresh + right.weightRefresh,
  weightNoOp: left.weightNoOp + right.weightNoOp,
  weightPropagate: left.weightPropagate + right.weightPropagate,
  recordInsert: left.recordInsert + right.recordInsert,
  recordUpdate: left.recordUpdate + right.recordUpdate,
  leafSplit: left.leafSplit + right.leafSplit,
  positionScan: left.positionScan + right.positionScan,
  findByRecordIndex: left.findByRecordIndex + right.findByRecordIndex,
  weightIndexLookup: left.weightIndexLookup + right.weightIndexLookup,
  weightedNeighborScan: left.weightedNeighborScan + right.weightedNeighborScan,
});

/** Categories that contribute to the historical aggregate structural count. */
/**
 * Categories that contribute to the historical {@link sequenceTreeOperations}
 * aggregate. Entry/cursor/`leafLocate` counters are diagnostic-only and
 * intentionally excluded so the aggregate stays comparable to Phase 6.
 */
export const SEQUENCE_OP_AGGREGATE_CATEGORIES: ReadonlyArray<SequenceOpCategory> =
  [
    SequenceOpCategory.RootToLeaf,
    SequenceOpCategory.AncestorWalk,
    SequenceOpCategory.NeighborLeaf,
    SequenceOpCategory.WeightRefresh,
    SequenceOpCategory.WeightNoOp,
    SequenceOpCategory.WeightPropagate,
    SequenceOpCategory.RecordInsert,
    SequenceOpCategory.RecordUpdate,
    SequenceOpCategory.LeafSplit,
    SequenceOpCategory.PositionScan,
  ];

/**
 * Entry/cursor diagnostics excluded from {@link SEQUENCE_OP_AGGREGATE_CATEGORIES}.
 * Call sites that count these must use `bumpDiagnostic` rather than `bump`, so
 * the default (profiling-off) structural path stays Phase-6-cheap.
 */
export const isDiagnosticSequenceOpCategory = (
  category: SequenceOpCategory,
): boolean =>
  category === SequenceOpCategory.LeafLocate ||
  category === SequenceOpCategory.CursorHit ||
  category === SequenceOpCategory.CursorMiss ||
  category === SequenceOpCategory.FindByRecordIndex ||
  category === SequenceOpCategory.WeightIndexLookup ||
  category === SequenceOpCategory.WeightedNeighborScan;
