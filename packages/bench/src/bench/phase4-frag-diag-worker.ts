/** Phase 4 fragmentation attribution for one causal paper apply. */
import { performance } from "node:perf_hooks";

import { EgWalkerReplica } from "@softmaple/eg-walker";

import { loadPaperTraceCausalBatches } from "./paper-trace-causal-batches";
import { parseDatasetList } from "./paper-traces";

const paperRoot = process.argv[2];
const datasets = parseDatasetList(process.argv[3] ?? "A2,C1,C2,S3");
if (!paperRoot) {
  throw new Error("usage: phase4-frag-diag-worker <paper-root> [datasets]");
}

for (const dataset of datasets) {
  const loaded = loadPaperTraceCausalBatches(paperRoot, dataset, {
    batchEvents: 4096,
  });
  const replica = new EgWalkerReplica(`phase4-frag:${dataset}`);
  const started = performance.now();
  for (const batch of loaded.batches) {
    replica.applyCausalBatch(batch);
  }
  const applyMs = performance.now() - started;
  const stats = replica.getReplayStats();
  const retreat = stats.lifetimeRetreats;
  const advance = stats.lifetimeAdvances;
  const toggled = retreat + advance;
  const transitions = stats.lifetimePrepareTransitions;
  const splits = stats.lifetimeRecordSplitByReason;
  const splitTotal =
    splits.concurrentInsert + splits.deleteIsolate + splits.prepareIsolate;
  console.log(
    JSON.stringify({
      dataset,
      applyMs,
      eventCount: loaded.eventCount,
      batchCount: loaded.batches.length,
      prepareTransitions: transitions,
      retreatEvents: retreat,
      advanceEvents: advance,
      toggledEventsPerTransition: transitions ? toggled / transitions : 0,
      prepareToggleCount: stats.lifetimePrepareToggleCount,
      recordSplitCount: stats.lifetimeRecordSplitCount,
      recordSplitByReason: splits,
      splitReasonSum: splitTotal,
      prepareIsolateShare: splitTotal ? splits.prepareIsolate / splitTotal : 0,
      sequenceTreeOperations: stats.lifetimeSequenceTreeOperations,
      peakSequenceRecordCount: stats.peakSequenceRecordCount,
      sequenceRecordCount: stats.sequenceRecordCount,
      lifetimeTransitionApplies: stats.lifetimeTransitionApplies,
      lifetimeNonConflictingApplies: stats.lifetimeNonConflictingApplies,
    }),
  );
}
