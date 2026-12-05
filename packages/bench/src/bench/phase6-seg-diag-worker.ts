/** Phase 6 ordinary-delete segmentation apply-latency and fragment diag. */
import { performance } from "node:perf_hooks";

import { EgWalkerReplica } from "@softmaple/eg-walker";

import { loadPaperTraceCausalBatches } from "./paper-trace-causal-batches";
import { parseDatasetList } from "./paper-traces";

const paperRoot = process.argv[2];
const datasets = parseDatasetList(process.argv[3] ?? "A2");
const modeArg = process.argv[4] ?? "off";
if (!paperRoot) {
  throw new Error(
    "usage: phase6-seg-diag-worker <paper-root> [datasets] [off|treap|compact]",
  );
}

const mode =
  modeArg === "treap" || modeArg === "compact" || modeArg === "off"
    ? modeArg
    : (() => {
        throw new Error(`unknown mode ${modeArg}`);
      })();

for (const dataset of datasets) {
  const loadStarted = performance.now();
  const loaded = loadPaperTraceCausalBatches(paperRoot, dataset, {
    batchEvents: 4096,
  });
  const loadMs = performance.now() - loadStarted;

  const replica = new EgWalkerReplica(
    `phase6-seg:${dataset}:${mode}`,
    "",
    undefined,
    // ReplicaConstructorOptions is package-private; pass through for diag.
    { ordinaryDeleteSegmentation: mode } as never,
  );

  const applyStarted = performance.now();
  const batchLatencies: number[] = [];
  for (const batch of loaded.batches) {
    const batchStarted = performance.now();
    replica.applyCausalBatch(batch);
    batchLatencies.push(performance.now() - batchStarted);
  }
  const applyMs = performance.now() - applyStarted;
  const stats = replica.getReplayStats();
  const splits = stats.lifetimeRecordSplitByReason;
  const splitTotal =
    splits.concurrentInsert + splits.deleteIsolate + splits.prepareIsolate;
  batchLatencies.sort((left, right) => left - right);
  const percentile = (p: number): number => {
    if (batchLatencies.length === 0) {
      return 0;
    }
    const index = Math.min(
      batchLatencies.length - 1,
      Math.max(0, Math.ceil((p / 100) * batchLatencies.length) - 1),
    );
    return batchLatencies[index]!;
  };

  console.log(
    JSON.stringify({
      dataset,
      mode,
      loadMs,
      applyMs,
      processWallMs: loadMs + applyMs,
      eventCount: loaded.eventCount,
      batchCount: loaded.batches.length,
      batchLatencyP50: percentile(50),
      batchLatencyP95: percentile(95),
      batchLatencyP99: percentile(99),
      prepareTransitions: stats.lifetimePrepareTransitions,
      retreatEvents: stats.lifetimeRetreats,
      advanceEvents: stats.lifetimeAdvances,
      prepareToggleCount: stats.lifetimePrepareToggleCount,
      recordSplitCount: stats.lifetimeRecordSplitCount,
      recordSplitByReason: splits,
      splitReasonSum: splitTotal,
      sequenceTreeOperations: stats.lifetimeSequenceTreeOperations,
      peakSequenceRecordCount: stats.peakSequenceRecordCount,
      sequenceRecordCount: stats.sequenceRecordCount,
      lifetimeTransitionApplies: stats.lifetimeTransitionApplies,
      lifetimeNonConflictingApplies: stats.lifetimeNonConflictingApplies,
      rssMb: process.memoryUsage().rss / (1024 * 1024),
      heapUsedMb: process.memoryUsage().heapUsed / (1024 * 1024),
    }),
  );
}
