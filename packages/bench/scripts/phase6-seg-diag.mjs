/** Bundle and run Phase 6 segmentation apply-latency diagnostics. */
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "tsup";

const paperRoot = process.argv[2];
const datasets = process.argv[3] ?? "A2";
const mode = process.argv[4] ?? "off";
if (!paperRoot) {
  throw new Error(
    "usage: phase6-seg-diag.mjs <paper-root> [datasets] [off|treap|compact]",
  );
}

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = "/tmp/phase6/seg-diag-build";
mkdirSync(dir, { recursive: true });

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
process.stdout.write(child.stdout);
process.stderr.write(child.stderr);
process.exit(child.status ?? 1);
