/** Alternating fresh-process A/B for Phase 6 segmentation modes. */
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "tsup";

const paperRoot = process.argv[2];
const datasets = process.argv[3] ?? "A2";
const runs = Number(process.argv[4] ?? "10");
const modes = (process.argv[5] ?? "off,treap,compact").split(",");
if (!paperRoot || !Number.isFinite(runs) || runs < 1) {
  throw new Error(
    "usage: phase6-seg-ab.mjs <paper-root> [datasets] [runs] [modes]",
  );
}

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = "/tmp/phase6/seg-ab-build";
const outDir = "/opt/cursor/artifacts/phase6";
mkdirSync(dir, { recursive: true });
mkdirSync(outDir, { recursive: true });

await build({
  clean: true,
  dts: false,
  entry: {
    diag: join(packageRoot, "src/bench/phase6-seg-diag-worker.ts"),
  },
  format: ["esm"],
  minify: false,
  noExternal: [/.*/],
  outDir: dir,
  outExtension: () => ({ js: ".mjs" }),
  platform: "node",
  silent: true,
  sourcemap: false,
  splitting: false,
});

const results = [];
for (let run = 0; run < runs; run++) {
  for (const mode of modes) {
    const child = spawnSync(
      process.execPath,
      [
        "--expose-gc",
        "--max-old-space-size=6656",
        join(dir, "diag.mjs"),
        paperRoot,
        datasets,
        mode,
      ],
      { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
    );
    if (child.status !== 0) {
      process.stderr.write(child.stderr);
      process.exit(child.status ?? 1);
    }
    for (const line of child.stdout.trim().split("\n")) {
      if (!line) continue;
      const row = JSON.parse(line);
      results.push({ ...row, run });
      console.log(
        JSON.stringify({
          run,
          dataset: row.dataset,
          mode: row.mode,
          applyMs: row.applyMs,
          peakSequenceRecordCount: row.peakSequenceRecordCount,
          sequenceTreeOperations: row.sequenceTreeOperations,
          deleteIsolate: row.recordSplitByReason.deleteIsolate,
        }),
      );
    }
  }
}

const summarize = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const median = sorted[Math.floor((sorted.length - 1) / 2)];
  const variance =
    values.reduce((sum, value) => sum + (value - mean) ** 2, 0) /
    Math.max(1, values.length - 1);
  const stderr = Math.sqrt(variance / values.length);
  return {
    n: values.length,
    mean,
    median,
    min: sorted[0],
    max: sorted.at(-1),
    p95: sorted[Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1)],
    ci95HalfWidth: 1.96 * stderr,
  };
};

const summary = {};
for (const dataset of datasets.split(",")) {
  summary[dataset] = {};
  for (const mode of modes) {
    const rows = results.filter(
      (row) => row.dataset === dataset && row.mode === mode,
    );
    summary[dataset][mode] = {
      applyMs: summarize(rows.map((row) => row.applyMs)),
      processWallMs: summarize(rows.map((row) => row.processWallMs)),
      peakSequenceRecordCount: summarize(
        rows.map((row) => row.peakSequenceRecordCount),
      ),
      sequenceTreeOperations: summarize(
        rows.map((row) => row.sequenceTreeOperations),
      ),
      deleteIsolate: summarize(
        rows.map((row) => row.recordSplitByReason.deleteIsolate),
      ),
    };
  }
}

const payload = { runs, modes, datasets: datasets.split(","), results, summary };
writeFileSync(
  join(outDir, "seg-ab-summary.json"),
  `${JSON.stringify(payload, null, 2)}\n`,
);
console.log(JSON.stringify({ summary }, null, 2));
