import { OPERATION_TYPE } from "../../constants/operation-types";
import type { EventId, ExternalOperation } from "../../types";
import type {
  AnchorLanding,
  IndexedSequence,
  PrepareLanding,
} from "../indexed-sequence";
import {
  CUSTOM_EVENT_AGENT,
  type AugmentedCRDTItem,
  type ItemKey,
  type ItemTable,
} from "./engine-types";
import { EventItemIndex } from "./event-item-index";
import { OriginLeftIndex } from "./origin-left-index";
import { PendingInsertBuffer } from "./pending-insert-buffer";
import { RecordSplitter } from "./record-splitter";
import { FugueOrderIndex } from "./fugue-order-index";
import {
  findIntegrationPosition,
  INTEGRATION_SCAN_LIMIT_EXCEEDED,
} from "./yata-integration";

const NO_TRANSFORMED_OPERATIONS: ReadonlyArray<ExternalOperation> =
  Object.freeze([]);

const insertPrepareLanding: PrepareLanding<AugmentedCRDTItem> = {
  position: 0,
  offsetInRecord: 0,
  item: undefined,
  leaf: null,
  leafOffset: 0,
};

const insertAnchorLanding: AnchorLanding<AugmentedCRDTItem> = {
  position: -1,
  item: undefined,
};

export interface InsertHandlerDeps {
  readonly sequence: IndexedSequence<AugmentedCRDTItem>;
  readonly items: ItemTable;
  readonly eventItems: EventItemIndex;
  readonly originLeftIndex: OriginLeftIndex;
  readonly recordSplitter: RecordSplitter;
  readonly fugueOrder: FugueOrderIndex;
  readonly pendingInsert: PendingInsertBuffer;
  readonly applyPendingSplice: (effectIndex: number, text: string) => void;
  readonly flushPendingInsert: () => void;
  readonly itemToEffectIndex: (target: AugmentedCRDTItem) => number;
  readonly insertText: (index: number, text: string) => void;
  readonly recordIntegrationProbe: () => void;
  readonly useLinearIntegrationOracle: () => boolean;
  /**
   * Probes the next conflict scan may take before {@link fugueOrder} has to
   * be built instead.
   */
  readonly integrationScanLimit: () => number;
  /** Formats an item's event ID for the linear scan's tie-breaks. */
  readonly eventIdOf: (item: AugmentedCRDTItem) => EventId;
  /**
   * When true, typed-run extension may append onto ordinary records that
   * already carry segmented delete/effect state.
   */
  readonly allowSegmentedTypedRunExtension: () => boolean;
}

export interface InsertTailResult {
  item: AugmentedCRDTItem | null;
}

/**
 * Shared eligibility gate for scalar and packed typed-run extension.
 *
 * The caller proves that the insert lands immediately after `item` in the
 * prepare view. This helper owns every mutable run invariant, including the
 * cached successor bound in {@link EventItemIndex}; packed replay must never
 * append a span by checking only document position.
 */
export const canExtendTypedRun = (
  item: AugmentedCRDTItem,
  agent: number,
  startSequence: number,
  additionalLength: number,
  deps: InsertHandlerDeps,
  allowSegmentedExtension = false,
): boolean =>
  typeof item.content === "string" &&
  item.run &&
  item.agent === agent &&
  item.sequence + item.content.length === startSequence &&
  item.prepareState === 1 &&
  !item.everDeleted &&
  (item.segmented === undefined || allowSegmentedExtension) &&
  !deps.originLeftIndex.has(item.id) &&
  deps.eventItems.canExtendRunItem(item, additionalLength);

/**
 * Extend an already-validated typed run with one sequence/tree update.
 * Returns the effect insertion index when text materialization is eager.
 */
export const applyTypedRunExtension = (
  item: AugmentedCRDTItem,
  insertedText: string,
  deps: InsertHandlerDeps,
  deferTextMaterialization: boolean,
): number | null => {
  if (typeof item.content !== "string" || insertedText.length === 0) {
    throw new Error("Typed-run extension requires materialized text");
  }
  const previousLength = item.content.length;
  // Segmented records may hide deleted units: the effect document offset is
  // the effect-visible width, not the full content length.
  const previousEffectLength = item.segmented?.effectLength ?? previousLength;
  item.content += insertedText;
  const visibility = item.segmented;
  if (visibility !== undefined) {
    visibility.state.extendContentLength(insertedText.length);
  }
  deps.sequence.updateItem(item);
  if (deferTextMaterialization) {
    return null;
  }

  const effectIndex = deps.itemToEffectIndex(item) + previousEffectLength;
  deps.pendingInsert.append(effectIndex, insertedText, deps.applyPendingSplice);
  return effectIndex;
};

/**
 * Integrate the insert event at `localVersion`.
 *
 * `agent` and `eventSequence` are the event's canonical ID parts, or
 * {@link CUSTOM_EVENT_AGENT} for an event whose ID is not canonical.
 */
export const applyInsert = (
  localVersion: number,
  agent: number,
  eventSequence: number,
  operationIndex: number,
  insertedText: string,
  deps: InsertHandlerDeps,
  collectTransformedOperations: boolean,
  deferTextMaterialization: boolean,
  knownTail: AugmentedCRDTItem | null = null,
  tailResult?: InsertTailResult,
): ReadonlyArray<ExternalOperation> => {
  const {
    sequence,
    items,
    eventItems,
    originLeftIndex,
    recordSplitter,
    fugueOrder,
    pendingInsert,
    flushPendingInsert,
    itemToEffectIndex,
    insertText,
    useLinearIntegrationOracle,
  } = deps;

  if (tailResult !== undefined) {
    tailResult.item = null;
  }

  if (insertedText.length === 0) {
    eventItems.set(localVersion, []);
    return NO_TRANSFORMED_OPERATIONS;
  }

  const canonical = agent >= 0;
  const useOracle = useLinearIntegrationOracle();
  const knownBoundary =
    !useOracle &&
    knownTail !== null &&
    knownTail.prepareState === 1 &&
    !knownTail.everDeleted &&
    !originLeftIndex.has(knownTail.id);
  let firstInsertPosition = -1;
  let originLeftRecord: AugmentedCRDTItem | undefined = knownBoundary
    ? (knownTail ?? undefined)
    : undefined;
  let originLeft = originLeftRecord?.id ?? null;
  let originRightPosition: number | null = null;
  let originRight: ItemKey | null = null;
  let conflictRegionEmpty = knownBoundary;

  if (!knownBoundary) {
    try {
      if (operationIndex === 0) {
        if (sequence.prepareLength < 0) {
          sequence.prepareBoundaryToPositionAndOffset(operationIndex);
        }
        firstInsertPosition = 0;
        originLeftRecord = undefined;
        originLeft = null;
        if (sequence.findFirstAnchor(insertAnchorLanding)) {
          const candidate = insertAnchorLanding.item;
          if (candidate !== undefined && candidate.originLeft === null) {
            originRightPosition = insertAnchorLanding.position;
            originRight = candidate.id;
          }
        }
        const rightBound = originRightPosition ?? sequence.length;
        conflictRegionEmpty = rightBound === 0;
      } else {
        if (
          !Number.isSafeInteger(operationIndex) ||
          operationIndex < 0 ||
          operationIndex > sequence.prepareLength
        ) {
          // Delegate out-of-range / non-integer errors to keep identical messages.
          sequence.prepareBoundaryToPositionAndOffset(operationIndex);
        }
        sequence.findPrepareLanding(
          operationIndex - 1,
          false,
          insertPrepareLanding,
        );
        const landedPosition = insertPrepareLanding.position;
        const landedItem = insertPrepareLanding.item!;
        const splitOffset = insertPrepareLanding.offsetInRecord + 1;
        let didSplit = false;
        if (splitOffset < landedItem.content.length) {
          recordSplitter.splitRecordItem(landedItem, splitOffset);
          didSplit = true;
        }
        firstInsertPosition = landedPosition + 1;
        originLeftRecord = landedItem;
        originLeft = landedItem.id;

        // Fast path: check typed-run extension before searching for originRight,
        // since an extendable run has originRight === null and no children.
        if (
          !didSplit &&
          insertedText.length === 1 &&
          canonical &&
          landedItem.originRight === null &&
          canExtendTypedRun(
            landedItem,
            agent,
            eventSequence,
            insertedText.length,
            deps,
            deps.allowSegmentedTypedRunExtension(),
          )
        ) {
          const effectIndex = applyTypedRunExtension(
            landedItem,
            insertedText,
            deps,
            deferTextMaterialization,
          );
          if (tailResult !== undefined) {
            tailResult.item = landedItem;
          }
          if (deferTextMaterialization) {
            return NO_TRANSFORMED_OPERATIONS;
          }
          if (effectIndex === null) {
            throw new Error(
              "Typed-run extension did not produce an effect index",
            );
          }
          return collectTransformedOperations
            ? [
                {
                  type: OPERATION_TYPE.INSERT,
                  index: effectIndex,
                  text: insertedText,
                },
              ]
            : NO_TRANSFORMED_OPERATIONS;
        }

        const foundAnchor = didSplit
          ? sequence.findNextAnchorAfterItem(
              landedItem,
              landedPosition,
              insertAnchorLanding,
            )
          : sequence.findNextAnchorAfterLeaf(
              insertPrepareLanding.leaf!,
              insertPrepareLanding.leafOffset + 1,
              firstInsertPosition,
              insertAnchorLanding,
            );
        if (foundAnchor) {
          const candidate = insertAnchorLanding.item;
          if (candidate !== undefined && candidate.originLeft === originLeft) {
            originRightPosition = insertAnchorLanding.position;
            originRight = candidate.id;
          }
        }

        const rightBound = originRightPosition ?? sequence.length;
        conflictRegionEmpty = firstInsertPosition === rightBound;
      }
    } finally {
      insertPrepareLanding.item = undefined;
      insertPrepareLanding.leaf = null;
      insertAnchorLanding.item = undefined;
    }
  } else if (
    insertedText.length === 1 &&
    canonical &&
    originLeftRecord !== undefined &&
    originLeftRecord.originRight === null &&
    canExtendTypedRun(
      originLeftRecord,
      agent,
      eventSequence,
      insertedText.length,
      deps,
      deps.allowSegmentedTypedRunExtension(),
    )
  ) {
    const effectIndex = applyTypedRunExtension(
      originLeftRecord,
      insertedText,
      deps,
      deferTextMaterialization,
    );
    if (tailResult !== undefined) {
      tailResult.item = originLeftRecord;
    }
    if (deferTextMaterialization) {
      return NO_TRANSFORMED_OPERATIONS;
    }
    if (effectIndex === null) {
      throw new Error("Typed-run extension did not produce an effect index");
    }

    return collectTransformedOperations
      ? [
          {
            type: OPERATION_TYPE.INSERT,
            index: effectIndex,
            text: insertedText,
          },
        ]
      : NO_TRANSFORMED_OPERATIONS;
  }

  // The whole insert becomes one record with the origins of its first code
  // unit, so the integration scan runs once, and only when the conflict
  // region isn't empty. Single-character INSERTs from a canonical
  // `replicaId:sequence` author seed a typed-run record so that later
  // contiguous events from the same author can extend it in-place (the
  // coalescing branch above). A multi-character INSERT becomes an insert-run
  // record standing for the chain of per-code-unit items in which each code
  // unit's left origin is the one before it. No existing record can name a
  // code unit of a brand-new event, so that chain always lands contiguously.
  // A later insert or delete inside the run splits it there (RecordSplitter)
  // instead of every code unit costing an item, B-tree slots and a Fugue node
  // up front.
  const firstItem: AugmentedCRDTItem = {
    id: items.nextKey(),
    agent: canonical ? agent : CUSTOM_EVENT_AGENT,
    sequence: canonical ? eventSequence : localVersion,
    offset: 0,
    content: insertedText,
    originLeft,
    originRight,
    everDeleted: false,
    prepareState: 1,
    run: canonical && insertedText.length === 1,
    placeholder: undefined,
    segmented: undefined,
    external: undefined,
    sequenceLeaf: null,
    sequenceLeafOffset: -1,
    runNode: null,
  };
  let firstPosition = firstInsertPosition;
  if (!conflictRegionEmpty) {
    firstPosition = findConflictPosition(
      firstItem,
      localVersion,
      useOracle,
      deps,
    );
  } else if (!useOracle) {
    fugueOrder.integrateAtKnownPosition(firstItem);
  }
  if (knownBoundary) {
    if (
      originLeftRecord === undefined ||
      !sequence.insertAfter(originLeftRecord, firstItem)
    ) {
      throw new Error(
        `Known insert boundary unavailable for event ${localVersion}`,
      );
    }
  } else if (conflictRegionEmpty && originLeftRecord !== undefined) {
    sequence.insertAfter(originLeftRecord, firstItem);
  } else {
    sequence.insert(firstPosition, firstItem);
  }
  items.add(firstItem);
  originLeftIndex.track(firstItem.id, firstItem.originLeft);

  if (tailResult !== undefined) {
    tailResult.item = firstItem;
  }

  if (firstItem.run) {
    eventItems.registerRunItem(firstItem);
  } else if (insertedText.length === 1) {
    eventItems.setOne(localVersion, firstItem.id);
  } else {
    eventItems.setInsertRun(localVersion, firstItem.id);
  }

  // Cold replay callers only need the final document. The sequence already
  // carries the authoritative effect-visible state, so avoid an effect-rank
  // lookup and persistent-rope splice for every historical insert. The
  // engine materializes the final rope once after replay completes.
  if (deferTextMaterialization) {
    return NO_TRANSFORMED_OPERATIONS;
  }

  const effectIndex = itemToEffectIndex(firstItem);
  // A non-coalesced insert (multi-character event, new typed-run seed,
  // or non-empty conflict region) must observe the current document so
  // {@link effectIndex} aligns with the engine's resulting text. Drain
  // any open typed-run buffer before splicing. Hoist the empty-buffer
  // check inline because this is the per-event hot path for non-coalescing
  // inserts and the buffer is empty on every full-replay event.
  if (!pendingInsert.isEmpty()) {
    flushPendingInsert();
  }
  insertText(effectIndex, insertedText);

  return collectTransformedOperations
    ? [
        {
          type: OPERATION_TYPE.INSERT,
          index: effectIndex,
          text: insertedText,
        },
      ]
    : NO_TRANSFORMED_OPERATIONS;
};

/**
 * Position of an insert whose conflict region is not empty.
 *
 * Until the engine's {@link FugueOrderIndex} is built, run the paper's linear
 * scan, which almost always stops at the first record, within the probes left
 * in the engine's scan budget. A scan that would overrun the budget builds the
 * index instead, and the index places this insert and every later one, so
 * adversarial inputs stay logarithmic. The linear oracle always scans.
 */
const findConflictPosition = (
  item: AugmentedCRDTItem,
  localVersion: number,
  useOracle: boolean,
  deps: InsertHandlerDeps,
): number => {
  if (useOracle || !deps.fugueOrder.isBuilt) {
    const scanned = findIntegrationPosition(
      item,
      deps.sequence,
      deps.items,
      deps.eventIdOf,
      deps.recordIntegrationProbe,
      useOracle ? Number.POSITIVE_INFINITY : deps.integrationScanLimit(),
    );
    if (scanned !== INTEGRATION_SCAN_LIMIT_EXCEEDED) {
      return scanned;
    }
  }
  const indexed = deps.fugueOrder.integrate(item);
  if (indexed === null) {
    throw new Error(`Fugue order index unavailable for event ${localVersion}`);
  }
  return indexed;
};
