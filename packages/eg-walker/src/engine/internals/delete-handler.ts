import type { ExternalOperation } from "../../types";
import type { IndexedSequence, PrepareLanding } from "../indexed-sequence";
import { DeleteTargetIndex } from "./delete-target-index";
import {
  PLACEHOLDER_AGENT,
  visibilitySliceOf,
  type AugmentedCRDTItem,
} from "./engine-types";
import { PendingInsertBuffer } from "./pending-insert-buffer";
import { RecordSplitter } from "./record-splitter";
import type { PlaceholderPhysicalSlice } from "./segmented-placeholder";
import { coalesceDeleteRuns } from "./text-utils";

const NO_TRANSFORMED_OPERATIONS: ReadonlyArray<ExternalOperation> =
  Object.freeze([]);

const deletePrepareLanding: PrepareLanding<AugmentedCRDTItem> = {
  position: 0,
  offsetInRecord: 0,
  item: undefined,
  leaf: null,
  leafOffset: 0,
};

export interface DeleteHandlerDeps {
  readonly sequence: IndexedSequence<AugmentedCRDTItem>;
  readonly deleteTargets: DeleteTargetIndex;
  readonly recordSplitter: RecordSplitter;
  readonly pendingInsert: PendingInsertBuffer;
  readonly flushPendingInsert: () => void;
  readonly itemToEffectIndex: (target: AugmentedCRDTItem) => number;
  readonly deleteText: (index: number, length: number) => void;
  /**
   * Lazily attach segmented prepare/effect state to an ordinary multi-unit
   * record so a partial delete can avoid {@link RecordSplitter.splitRecordForDelete}.
   * Returns null when the experimental path is disabled.
   */
  readonly ensureOrdinarySegmented: (
    item: AugmentedCRDTItem,
  ) => PlaceholderPhysicalSlice<AugmentedCRDTItem> | null;
}

/**
 * Apply the delete event at `localVersion`, or at `packedOrderIndex` during
 * packed replay, whose targets are keyed by replay order until retained.
 */
export const applyDelete = (
  localVersion: number | null,
  operationIndex: number,
  operationLength: number,
  deps: DeleteHandlerDeps,
  collectTransformedOperations: boolean,
  deferTextMaterialization: boolean,
  packedOrderIndex?: number,
): ReadonlyArray<ExternalOperation> => {
  if (localVersion === null && packedOrderIndex === undefined) {
    throw new Error("Delete event is required outside packed replay");
  }
  const {
    sequence,
    deleteTargets,
    recordSplitter,
    pendingInsert,
    flushPendingInsert,
    itemToEffectIndex,
    deleteText,
    ensureOrdinarySegmented,
  } = deps;
  if (packedOrderIndex !== undefined) {
    // Packed-order validation must precede every sequence, text, and target
    // mutation. The commit below is then infallible for this replay step.
    deleteTargets.assertPackedOrderAvailable(packedOrderIndex);
  }

  // Any concurrent insert or delete breaks the typed-run we may have been
  // coalescing into the pending-insert buffer. Flush before we start carving
  // records and slicing the document text so the per-slot {@link effectIndex}
  // arithmetic below operates on the materialised document. Hoist the
  // empty-buffer check inline because `applyDelete` is on the per-event hot
  // path and the buffer is empty on every non-coalescing trace, so the
  // inline check saves a function call on the common case.
  if (!pendingInsert.isEmpty()) {
    flushPendingInsert();
  }
  const targetGroup = deleteTargets.beginRecord();
  const outputDeleteIndexes: number[] | null = collectTransformedOperations
    ? []
    : null;
  let remaining = operationLength;

  try {
    while (remaining > 0) {
      sequence.findPrepareLanding(operationIndex, false, deletePrepareLanding);
      const landing = deletePrepareLanding;
      const candidate = landing.item;
      if (!candidate) {
        // The ranked B-tree just told us the prepare-weight prefix sum lands
        // on `landing.position`, so a missing record there means the tree's
        // aggregates disagree with its children — a structural bug we want to
        // surface, not silently truncate the delete around.
        throw new Error(
          `Engine bug: prepare-index ${operationIndex} landed at sequence position ` +
            `${landing.position} but no record exists there (remaining=${remaining}).`,
        );
      }

      let visibility = visibilitySliceOf(candidate);
      if (visibility === undefined && candidate.content.length > 1) {
        // Partial delete of a multi-unit ordinary/typed/insert run: attach
        // segmented prepare/effect state instead of DeleteIsolate carving.
        // A delete that covers the whole record from offset 0 keeps the
        // uniform scalar path below. Checkpoint placeholders without a
        // visibility slice, and ordinary records whose scalars are already
        // non-uniform, fall back to physical isolation.
        const coversWholeRecord =
          landing.offsetInRecord === 0 && remaining >= candidate.content.length;
        if (!coversWholeRecord) {
          if (
            candidate.agent !== PLACEHOLDER_AGENT &&
            !candidate.everDeleted &&
            candidate.prepareState === 1
          ) {
            const ensured = ensureOrdinarySegmented(candidate);
            if (ensured !== null) {
              visibility = ensured;
            }
          }
          if (visibility === undefined) {
            const availableInRecord =
              candidate.content.length - landing.offsetInRecord;
            const toDelete = Math.min(remaining, availableInRecord);
            const middle = recordSplitter.splitRecordForDelete(
              candidate,
              landing.offsetInRecord,
              toDelete,
            );
            deleteTargets.appendItem(targetGroup, middle.id);
            if (!middle.everDeleted) {
              if (!deferTextMaterialization) {
                const effectIndex = itemToEffectIndex(middle);
                if (collectTransformedOperations) {
                  for (let k = 0; k < toDelete; k++) {
                    outputDeleteIndexes?.push(effectIndex);
                  }
                }
                deleteText(effectIndex, toDelete);
              }
            }
            middle.everDeleted = true;
            middle.prepareState += 1;
            sequence.updateItem(middle);
            remaining -= toDelete;
            continue;
          }
        }
      }

      if (visibility !== undefined) {
        const state = visibility.state;
        if (deferTextMaterialization) {
          if (remaining === 1) {
            const absoluteOffset = visibility.start + landing.offsetInRecord;
            state.deletePrepareVisibleUnitInSlice(
              visibility,
              landing.offsetInRecord,
            );
            deleteTargets.appendPlaceholderRange(
              targetGroup,
              state,
              absoluteOffset,
              absoluteOffset + 1,
            );
            sequence.updateItem(candidate);
            remaining = 0;
            continue;
          }
          const result = state.deletePrepareVisibleInSlice(
            visibility,
            landing.offsetInRecord,
            remaining,
          );
          let deletedLength = 0;
          for (const range of result.ranges) {
            deleteTargets.appendPlaceholderRange(
              targetGroup,
              state,
              range.start,
              range.end,
            );
            deletedLength += range.end - range.start;
          }
          if (deletedLength === 0) {
            throw new Error(
              `Engine bug: segmented record ${candidate.id} had positive prepare weight but no visible range`,
            );
          }
          sequence.updateItem(candidate);
          remaining -= deletedLength;
          continue;
        }

        const absoluteStart = visibility.start + landing.offsetInRecord;
        const ranges = state.collectPrepareVisibleRanges(
          absoluteStart,
          visibility.end,
          remaining,
        );
        let deletedLength = 0;
        const affected = new Set<AugmentedCRDTItem>();
        for (const range of ranges) {
          deleteTargets.appendPlaceholderRange(
            targetGroup,
            state,
            range.start,
            range.end,
          );

          if (!deferTextMaterialization) {
            const effectRanges = state.collectEffectVisibleRanges(
              range.start,
              range.end,
            );
            // Delete disjoint effect-visible spans from right to left. Removing
            // an earlier span first would shift the effect indexes of every
            // later span while the segmented state still describes the
            // pre-delete document.
            for (let index = effectRanges.length - 1; index >= 0; index--) {
              const effectRange = effectRanges[index];
              if (effectRange === undefined) {
                continue;
              }
              const effectIndex =
                itemToEffectIndex(candidate) +
                state.effectLengthInRange(visibility.start, effectRange.start);
              const effectLength = effectRange.end - effectRange.start;
              if (collectTransformedOperations) {
                for (let index = 0; index < effectLength; index++) {
                  outputDeleteIndexes?.push(effectIndex);
                }
              }
              deleteText(effectIndex, effectLength);
            }
          }

          for (const slice of state.applyDeleteRange(range.start, range.end)) {
            const owner = slice.owner;
            if (owner !== null) {
              affected.add(owner);
            }
          }
          deletedLength += range.end - range.start;
        }
        if (deletedLength === 0) {
          throw new Error(
            `Engine bug: segmented record ${candidate.id} had positive prepare weight but no visible range`,
          );
        }
        sequence.updateItems(affected);
        remaining -= deletedLength;
        continue;
      }

      // Whole-record deletes (or single-unit records) mark scalar
      // prepare/effect state in place. Partial multi-unit deletes take the
      // segmented path above.
      if (candidate.content.length > 1) {
        const availableInRecord =
          candidate.content.length - landing.offsetInRecord;
        const toDelete = Math.min(remaining, availableInRecord);
        deleteTargets.appendItem(targetGroup, candidate.id);
        if (!candidate.everDeleted) {
          if (!deferTextMaterialization) {
            const effectIndex = itemToEffectIndex(candidate);
            if (collectTransformedOperations) {
              for (let k = 0; k < toDelete; k++) {
                outputDeleteIndexes?.push(effectIndex);
              }
            }
            deleteText(effectIndex, toDelete);
          }
        }

        candidate.everDeleted = true;
        candidate.prepareState += 1;
        sequence.updateItem(candidate);
        remaining -= toDelete;
        continue;
      }

      deleteTargets.appendItem(targetGroup, candidate.id);
      if (!candidate.everDeleted) {
        if (!deferTextMaterialization) {
          const effectIndex = itemToEffectIndex(candidate);
          if (collectTransformedOperations) {
            outputDeleteIndexes?.push(effectIndex);
          }
          deleteText(effectIndex, 1);
        }
      }
      candidate.everDeleted = true;
      candidate.prepareState += 1;
      sequence.updateItem(candidate);
      remaining -= 1;
    }
  } catch (error) {
    deleteTargets.abortRecord(targetGroup);
    throw error;
  } finally {
    deletePrepareLanding.item = undefined;
    deletePrepareLanding.leaf = null;
  }

  if (packedOrderIndex === undefined) {
    deleteTargets.commitRecord(localVersion!, targetGroup);
  } else {
    deleteTargets.commitPackedRecord(packedOrderIndex, targetGroup);
  }

  return outputDeleteIndexes === null
    ? NO_TRANSFORMED_OPERATIONS
    : coalesceDeleteRuns(outputDeleteIndexes);
};
