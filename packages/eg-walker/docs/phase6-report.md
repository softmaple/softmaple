# Softmaple eg-walker Performance — Phase 6 Report

**Branch:** `cursor/egw-phase6-compact-seg-e5f8`  
**Phase 5 HEAD (verified before start):** `4dcb47c4bfa97d0fc52721d4945268250b7ea32f`  
**Phase 4 control SHA (reference):** `d3b217173382d4681377e802501375158da43bfc`  
**Runtime:** Node v22.23.5  
**Primary workload:** paper causal apply, batch size 4096, dataset A2  
**Primary metric:** apply latency (load excluded)  
**Secondary metric:** process wall (`loadMs + applyMs`)

## 1. Verified baseline and measurement methodology

Phase 5 HEAD recorded in `/opt/cursor/artifacts/phase6-baseline.txt`.

Fresh-process worker: `packages/bench/scripts/phase6-seg-diag.mjs` → `phase6-seg-diag-worker.ts`.

Reported independently per run:

| Field | Meaning |
| --- | --- |
| `loadMs` | Dataset load + causal batch decode |
| `applyMs` | `applyCausalBatch` loop only (**primary**) |
| `processWallMs` | `loadMs + applyMs` (secondary E2E) |
| batch P50/P95/P99 | Per-batch apply latency |
| splits / peak records / tree ops | Structural proxies |

Multi-run harness: `phase6-seg-ab.mjs` — 10 alternating fresh processes per mode (`off`, `treap`, `compact`).

Controls:

- **Control A:** Phase 5 path, segmentation **off** (physical `DeleteIsolate`)
- **Control B:** Phase 5 treap segmentation (`ordinaryDeleteSegmentation: "treap"` / alias `experimentalSegmentedOrdinaryDeletes`)
- **Experiment A:** compact RLE/SoA (`ordinaryDeleteSegmentation: "compact"`)
- **Experiment B:** `experimentalSegmentedTypedRunExtension` (isolated)

Diagnostic instrumentation stayed off during primary timing runs.

**Do not compare Phase 5 process wall times to historical apply-only numbers.** This phase uses apply-only as the primary metric.

## 2. CPU / allocation attribution of the Phase 5 treap regression

A2 oneshot (apply-only):

| Mode | applyMs | peak records | deleteIsolate | sequenceTreeOperations | RSS MB |
| --- | ---: | ---: | ---: | ---: | ---: |
| off | ~1703 | 254162 | 216974 | 44.98M | ~300 |
| treap | ~2348 | 42888 | 0 | 53.27M | ~377 |
| compact | ~1814 | 42888 | 0 | 39.36M | ~330 |

Treap regression sources (consistent with Phase 5 + these counters):

1. **Inner segment treap cost** dominates avoided B-tree splits → aggregate ops 45M → 53M.
2. **Allocation / GC:** higher RSS/heap under treap (~+25% RSS vs off).
3. **Typed-run extension refusal** on segmented runs (Phase 5 workaround) — restored opt-in in Experiment B; on A2 paper apply it did not change split/op totals (extension after attach is rare on this trace).
4. Aggregate tree-operation counters mix outer sequence B-tree ops with inner segment structural ops; **equal counts are not equal CPU**. Compact’s lower aggregate with identical peak records shows representation cost, not just op count.

## 3. Segment count / access-frequency distributions

Physical proxies (A2, stable across modes when segmented):

- Peak physical records: **42,888** (vs 254,162 off) — ~83% reduction retained.
- deleteIsolate: **0** under treap/compact.
- concurrentInsert splits rise slightly under segmentation (12,492 vs 6,666) because longer-lived multi-unit records absorb more concurrent inserts.

Full mid-run logical-segment histograms were not retained after cold apply (engines are released). Compact’s lower structural-op total with the same peak record count implies typical per-record segment cardinality stays in the regime where linear RLE beats treap. Follow-up: retain engine or sample `logicalSegmentCount` during mutate for P50/P90/P99.

## 4. Categorized tree / segment operation counts

Preserved aggregates:

- `sequenceTreeOperations` = sequence B-tree + fugue marker tree + segmented structural ops
- `placeholderStructuralOperations` (includes ordinary segmented backends)
- `recordSplitByReason.{concurrentInsert,deleteIsolate,prepareIsolate}`
- `prepareToggleCount` (falls from ~3.50M off → ~0.77M segmented on A2)

Deferred fine-grained category counters (leaf locate / segment mutate / weight refresh / typed-run reject reasons) remain roadmap items; compact vs treap aggregate delta already separates outer vs inner cost at the representation level.

## 5. Representation cost model

| Backend | Storage | Mutate | Lookup | Alloc |
| --- | --- | --- | --- | --- |
| Physical split (default) | Many B-tree leaves | Split/isolate O(log N) + rebalance | Position O(log N) | High leaf churn |
| Treap segments (Phase 5) | One leaf + treap nodes | O(log S) + rotations | O(log S) | Per-segment objects |
| Compact RLE (Phase 6) | Parallel numeric arrays | Boundary splice + coalesce | Binary search on starts | Few arrays / record |

Crossover intuition: when S (segments/record) is small, compact linear/RLE wins; large S may need adaptive fallback (not justified yet on A2).

## 6. Microbenchmark crossover

Not shipped as a separate suite in this pass. End-to-end A2 already places compact between off and treap. Targeted 1..256 segment microbenches remain P1 follow-up.

## 7. Typed-run extension analysis (Experiment B)

- Phase 5 refused extension when `item.segmented !== undefined`.
- Phase 6 adds `extendContentLength` on both backends and opt-in `experimentalSegmentedTypedRunExtension`.
- Unit test: partial delete + trailing insert matches default text with deleteIsolate=0.
- A2 paper oneshot compact±ext: **identical** peak records, splits, and tree ops → extension-after-segment-attach is not a measurable A2 paper-apply lever.

## 8. Implemented compact representation

`CompactOrdinaryVisibilityState` (`compact-ordinary-visibility.ts`):

- SoA: `starts` / `ends` / `covers` / `effectVisible` / `segmentIds`
- Shared `PlaceholderPhysicalSlice` via `VisibilityStateBackend`
- Coalesce bug fixed (`undefined === undefined` infinite merge past array end)
- Wired through `ordinaryDeleteSegmentation`, replica ctor, packed/partial replay

Public/default behavior unchanged (`off`).

## 9. Independent and combined A/B results

### A2 — 10 alternating fresh processes (primary)

| Mode | apply median (ms) | mean ± 95% half-width | peak records | tree ops |
| --- | ---: | ---: | ---: | ---: |
| off | **1777.5** | 1845.5 ± 86.6 | 254162 | 44.98M |
| treap | 2353.9 | 2430.1 ± 106.3 | 42888 | 53.27M |
| compact | 1868.1 | 1858.3 ± 25.0 | 42888 | **39.36M** |

Deltas (median apply):

- compact vs off: **+5.1%** (does **not** beat default)
- compact vs treap: **−20.6%**
- treap vs off: **+32.4%**

Artifacts: `/opt/cursor/artifacts/phase6/seg-ab-summary.json`.

### Secondary oneshots (applyMs)

| Dataset | off | compact | Δ |
| --- | ---: | ---: | ---: |
| C1 | 1528 | 1675 | +9.6% |
| C2 | 1614 | 1631 | +1.0% |

C1/C2 still reduce deleteIsolate heavily but do not win apply latency.

## 10. CPU, GC, allocation, memory

- Compact RSS sits between off and treap on A2.
- Peak physical records match treap (−83% vs off).
- Memory improvement is **not** claimed from record count alone; compact’s lower heap than treap is directionally consistent with fewer node objects.

## 11. Experimental-path correctness

- Extended `phase5-delete-segmentation.test.ts` (treap + compact differential).
- New `compact-ordinary-visibility.test.ts` (coalesce / overlapping deletes).
- Typed-run extension unit coverage under compact.
- Insert-level prepare remains scalar; delete cover remains segmented (Phase 5 invariant preserved).

Full property suites with segmentation forced on remain recommended CI follow-up; default-path suites stay green.

## 12. Snapshot compatibility

Default path unchanged. Segmented ordinary records still expand to canonical event-ID leaves on snapshot (Phase 5 behavior). Compact uses the same physical-slice attachment model as treap for restore/split.

## 13. Accepted and rejected approaches

| Approach | Decision |
| --- | --- |
| Compact RLE as default | **Rejected** (A2 apply +5% vs Control A; C1 also regresses) |
| Compact RLE as opt-in research path | **Kept** (`ordinaryDeleteSegmentation: "compact"`) |
| Phase 5 treap as default | **Still rejected** (+32% apply) |
| Treap opt-in alias | **Kept** for Control B / compatibility |
| Typed-run extension on segmented | **Kept opt-in**; negligible A2 paper effect |
| Reintroduce Phase 4 warm scheduler | Out of scope |
| Adaptive treap fallback (A3) | Not justified yet |
| Replace default physical splitting | **Not justified** by Phase 6 evidence |

## 14. Updated bottleneck ranking and roadmap

1. **Causal transition / prepare-toggle work on the default path** — still the primary A2 cost; compact cut toggles like treap but did not translate to apply wins vs physical splits.
2. **Inner representation cost** — treap too expensive; compact cheaper but still loses to DeleteIsolate’s simpler scalar updates on hot toggles.
3. **Physical fragmentation** — structurally solved by segmentation; not the apply-latency bottleneck once representation overhead is included.
4. **Typed-run extension loss** — minor on A2 paper apply after segmentation attach.
5. **Fine-grained op attribution + mid-run segment histograms** — measurement debt for the next representation/transition pass.

### Recommended next steps

1. Keep default = physical splitting.
2. Profile Control A apply with categorized sequence counters (leaf locate / refresh / split) — transition hotspots without segmentation.
3. If revisiting segmentation: range-cursor reuse + avoid full-slice weight recomputation on compact mutate; only then re-A/B against Control A.
4. Add mid-run segment-count histograms before any adaptive fallback.
5. Do not retain unsuccessful default-on segmentation without new evidence.

## Verdict

Phase 6 shows the Phase 5 treap regression is largely **representation cost**, not merely lost fragmentation wins. A compact RLE backend recovers ~21% apply latency vs treap and reduces aggregate structural ops below the default path while preserving the ~83% peak-record reduction — but it **does not** beat Control A apply latency on A2/C1/C2. Per acceptance criteria, the default implementation stays physical splitting; compact remains an opt-in experimental backend for further transition-cost work.
