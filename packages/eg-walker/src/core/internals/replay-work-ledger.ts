/**
 * Phase 8 replay work ledger: separates newly accepted events from
 * reconstruction of previously integrated history.
 *
 * These counters are independent of {@link EngineStats.fullReplayCount}
 * (per-event prepare transitions inside an engine) and of replica
 * `incrementalApplies` (warm/linear integration without reconstruction).
 *
 * Definitions (committed work only; rolled back with failed batches):
 *
 * - `newlyIntegratedEvents`: events accepted into the graph for the first time.
 * - `replayEventApplications`: event applications performed during full or
 *   partial reconstruction (suffix length credited once per episode).
 * - `historicalEventReapplications`: portion of those applications that were
 *   already in the graph before the receive that triggered reconstruction.
 * - `newEventsProcessedThroughReplay`: portion of the receive that was applied
 *   through the reconstruction path rather than warm/incremental apply.
 *
 * Derived ratios (undefined when the denominator is zero):
 *
 * - TotalReplayRatio = replayEventApplications / newlyIntegratedEvents
 * - HistoricalReplayAmplification = historicalEventReapplications / newlyIntegratedEvents
 * - NewEventReplayRatio = newEventsProcessedThroughReplay / newlyIntegratedEvents
 */

export type ReplayWorkLedger = {
  readonly newlyIntegratedEvents: number;
  readonly replayEventApplications: number;
  readonly historicalEventReapplications: number;
  readonly newEventsProcessedThroughReplay: number;
  readonly fullReplayEpisodes: number;
  readonly partialReplayEpisodes: number;
};

export const emptyReplayWorkLedger = (): ReplayWorkLedger => ({
  newlyIntegratedEvents: 0,
  replayEventApplications: 0,
  historicalEventReapplications: 0,
  newEventsProcessedThroughReplay: 0,
  fullReplayEpisodes: 0,
  partialReplayEpisodes: 0,
});

/**
 * Compact per-episode diagnostic for overlapping-suffix analysis.
 * Retained only when `diagnoseReplayEpisodes` is enabled.
 */
export type ReplayEpisodeDiag = {
  readonly kind: "full" | "partial";
  readonly batchReceivedEvents: number;
  readonly graphEventCount: number;
  readonly checkpointEventCount: number;
  readonly replayBaseEventCount: number;
  readonly suffixLength: number;
  readonly historicalInSuffix: number;
  readonly newInSuffix: number;
  readonly engineReconstructed: true;
};

export const splitReplaySuffix = (
  graphEventCount: number,
  checkpointEventCount: number,
  receivedEvents: number,
): {
  readonly suffixLength: number;
  readonly historicalInSuffix: number;
  readonly newInSuffix: number;
} => {
  const suffixLength = Math.max(0, graphEventCount - checkpointEventCount);
  const newInSuffix = Math.min(Math.max(0, receivedEvents), suffixLength);
  const historicalInSuffix = Math.max(0, suffixLength - newInSuffix);
  return { suffixLength, historicalInSuffix, newInSuffix };
};

export const replayWorkRatios = (
  ledger: ReplayWorkLedger,
): {
  readonly totalReplayRatio: number | null;
  readonly historicalReplayAmplification: number | null;
  readonly newEventReplayRatio: number | null;
} => {
  const denom = ledger.newlyIntegratedEvents;
  if (denom === 0) {
    return {
      totalReplayRatio: null,
      historicalReplayAmplification: null,
      newEventReplayRatio: null,
    };
  }
  return {
    totalReplayRatio: ledger.replayEventApplications / denom,
    historicalReplayAmplification: ledger.historicalEventReapplications / denom,
    newEventReplayRatio: ledger.newEventsProcessedThroughReplay / denom,
  };
};
