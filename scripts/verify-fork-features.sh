#!/usr/bin/env bash
# Anti-regression gate for upstream merges into the NotTrap fork.
#
# Proves that the fork features listed in scripts/verify-fork-features.tsv
# (feature<TAB>test file) are still alive in the checkout this script runs in.
#
#   1. Static check (no install needed), comparing the working tree against the
#      fork release (FORK_REF) and the fork/upstream merge base (BASE_REF):
#        LOST_FILE    a file the fork added since BASE_REF is gone
#        LOST_TEST    a test title the fork added/renamed is gone from its file
#        DROPPED_FORK_TEST  a base test the fork rewrote is gone (upstream deleted it)
#        LOST_EXPORT  a symbol the fork exported from a file that upstream also
#                     changed is no longer exported
#        MISSING      a manifest test file is gone
#      Informational: UPSTREAM_DROPPED lists base tests that the fork still had
#      and the tree no longer has (expected for upstream add7ae1c1 deletions).
#   2. Runs the manifest tests with vitest per package (bun 1.4.5), and prints
#      a PASS/FAIL table per feature.
#
# Intentional losses go in scripts/verify-fork-features.allow, one per line:
#   LOST_FILE path | LOST_TEST path::title | DROPPED_FORK_TEST path::title
#   LOST_EXPORT path::name | MISSING path      (a bare path also allows every title in it)
#
# Usage: scripts/verify-fork-features.sh [options]
#   --static-only        only the static check
#   --tests-only         skip the static check
#   --browser            also run web *.browser.tsx tests (needs Playwright Chromium)
#   --feature NAME       restrict tests to a feature (repeatable); --list shows names
#   --package DIR        restrict tests to a package dir, e.g. apps/server (repeatable)
#   --chunk N            test files per vitest process (default 40)
#   --install            run `bun install --frozen-lockfile` first
#   --list               print features and test counts, then exit
#   --out DIR            report directory (default: $TMPDIR/verify-fork-features)
# Env: FORK_REF (default 841b877fa = v1.0.54), UPSTREAM_REF (default upstream/main),
#      BASE_REF (default merge-base FORK_REF UPSTREAM_REF), BUN_BIN_DIR.
set -uo pipefail

ROOT="$(git rev-parse --show-toplevel)" || exit 2
cd "$ROOT" || exit 2
SCRIPT_DIR="$ROOT/scripts"
MANIFEST="$SCRIPT_DIR/verify-fork-features.tsv"
ALLOW="$SCRIPT_DIR/verify-fork-features.allow"

BUN_BIN_DIR="${BUN_BIN_DIR:-$HOME/.cache/bun-1.4.5/node_modules/.bin}"
export PATH="$BUN_BIN_DIR:$PATH"
FORK_REF="${FORK_REF:-841b877fa}"
UPSTREAM_REF="${UPSTREAM_REF:-upstream/main}"

static=1 tests=1 browser=0 install=0 list=0
features=()
packages=()
CHUNK=40
OUT="${TMPDIR:-/tmp}/verify-fork-features"
while [ $# -gt 0 ]; do
  case "$1" in
    --static-only) tests=0 ;;
    --tests-only) static=0 ;;
    --browser) browser=1 ;;
    --feature) features+=("$2"); shift ;;
    --package) packages+=("$2"); shift ;;
    --chunk) CHUNK="$2"; shift ;;
    --install) install=1 ;;
    --list) list=1 ;;
    --out) OUT="$2"; shift ;;
    -h|--help) sed -n '2,37p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

if [ "$list" = 1 ]; then
  cut -f1 "$MANIFEST" | grep -v '^#' | sort | uniq -c
  exit 0
fi

if [ "$(bun --version 2>/dev/null)" != "1.4.5" ]; then
  echo "bun 1.4.5 not found in $BUN_BIN_DIR (got: $(bun --version 2>/dev/null || echo none))" >&2
  exit 2
fi
command -v node >/dev/null || { echo "node is required" >&2; exit 2; }
git rev-parse --verify -q "$FORK_REF^{commit}" >/dev/null || { echo "FORK_REF $FORK_REF not found" >&2; exit 2; }
if [ -z "${BASE_REF:-}" ]; then
  git rev-parse --verify -q "$UPSTREAM_REF^{commit}" >/dev/null \
    || { echo "UPSTREAM_REF $UPSTREAM_REF not found (git fetch upstream) or set BASE_REF" >&2; exit 2; }
  BASE_REF="$(git merge-base "$FORK_REF" "$UPSTREAM_REF")"
fi
mkdir -p "$OUT"
rm -f "$OUT"/*.json "$OUT"/*.log "$OUT"/*.txt "$OUT"/chunk-* 2>/dev/null
echo "tree=$(git rev-parse --short HEAD) fork=$FORK_REF base=$(git rev-parse --short "$BASE_REF") upstream=$UPSTREAM_REF out=$OUT"

ANALYZER="$OUT/analyzer.mjs"
cat >"$ANALYZER" <<'EOF'
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const [mode, fork, base, upstream, manifestPath, allowPath, outDir, ...rest] = process.argv.slice(2);
const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 28 });
const show = (ref, file) => {
  try { return execFileSync("git", ["show", `${ref}:${file}`], { encoding: "utf8", maxBuffer: 1 << 26, stdio: ["ignore", "pipe", "ignore"] }); }
  catch { return null; }
};
const disk = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null);
const lines = (s) => s.split("\n").filter((l) => l && !l.startsWith("#"));
const manifest = lines(fs.readFileSync(manifestPath, "utf8")).map((l) => l.split("\t"));

if (mode === "select") {
  // rest: [browser(0|1), ...features] -> prints package<TAB>relativeFile<TAB>feature
  const [browser, ...features] = rest;
  const pkgs = ["apps/server", "apps/web", "apps/desktop", "packages/shared", "packages/contracts", "scripts"];
  for (const [feature, file] of manifest) {
    if (features.length && !features.includes(feature)) continue;
    if (/\.browser\.tsx?$/.test(file) && browser !== "1") continue;
    if (!fs.existsSync(file)) continue;
    const pkg = pkgs.find((p) => file.startsWith(p + "/"));
    if (pkg) console.log(`${pkg}\t${file.slice(pkg.length + 1)}\t${feature}`);
  }
  process.exit(0);
}

if (mode === "report") {
  // rest: list of vitest json report files; maps results to features
  const byFile = new Map(manifest.map(([f, file]) => [file, f]));
  const stats = new Map();
  const failures = [];
  for (const report of rest) {
    if (!fs.existsSync(report)) continue;
    const pkg = path.basename(report, ".json");
    let json;
    try { json = JSON.parse(fs.readFileSync(report, "utf8")); } catch { continue; }
    for (const r of json.testResults ?? []) {
      const rel = path.relative(fs.realpathSync(process.cwd()), fs.existsSync(r.name) ? fs.realpathSync(r.name) : r.name);
      const feature = byFile.get(rel) ?? `unmapped(${pkg})`;
      const s = stats.get(feature) ?? { files: 0, failedFiles: 0, tests: 0, failed: 0 };
      s.files++;
      const failed = (r.assertionResults ?? []).filter((a) => a.status === "failed");
      s.tests += (r.assertionResults ?? []).length;
      s.failed += failed.length;
      if (r.status !== "passed" || failed.length) {
        s.failedFiles++;
        failures.push(`${feature}\t${rel}\t${failed.map((a) => a.fullName).join(" | ") || (r.message ?? "").split("\n")[0]}`);
      }
      stats.set(feature, s);
    }
  }
  console.log("feature\tfiles\tfailed_files\ttests\tfailed_tests");
  for (const [f, s] of [...stats].sort()) console.log(`${f}\t${s.files}\t${s.failedFiles}\t${s.tests}\t${s.failed}`);
  fs.writeFileSync(path.join(outDir, "test-failures.txt"), failures.join("\n") + (failures.length ? "\n" : ""));
  if (failures.length) { console.log(`\nFAILED (${failures.length} files):`); console.log(failures.join("\n")); }
  process.exit(failures.length ? 1 : 0);
}

// mode === "static"
const TITLE = /(?:^|[^\w.$])(?:it|test|describe|bench)(?:\.(?:only|skip|concurrent|sequential|todo|fails|effect|live|scoped|scopedLive|flakyTest|runIf\([^)]*\)|skipIf\([^)]*\)|each\((?:[^()]|\([^)]*\))*\)|layer\((?:[^()]|\([^)]*\))*\)))*\(\s*(["'`])((?:\\.|(?!\1)[\s\S])*?)\1/g;
const titles = (src) => new Map(src ? [...src.matchAll(TITLE)].map((m) => [m[2].replace(/\s+/g, " ").trim(), m.index]) : []);
// Whitespace-normalized body of the test starting at idx, up to its closing "})" at the same indent.
const block = (src, idx) => {
  // idx is the match start, one char before the keyword unless the match began at ^.
  const kw = /[\w]/.test(src[idx]) ? idx : idx + 1;
  const lineStart = src.lastIndexOf("\n", kw - 1) + 1;
  const indent = src.slice(lineStart, kw).match(/^\s*/)[0];
  const ls = src.slice(lineStart).split("\n");
  const out = [ls[0]];
  for (let i = 1; i < ls.length && i < 400; i++) {
    out.push(ls[i]);
    if (ls[i].startsWith(indent + "})") || ls[i].startsWith(indent + "}, ") || ls[i].startsWith(indent + ")")) break;
  }
  return out.join("\n").replace(/\s+/g, " ");
};
const EXPORT = /export\s+(?:declare\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?|const|let|var|class|abstract\s+class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/g;
const EXPORT_LIST = /export\s+(?:type\s+)?\{([^}]*)\}/g;
const exportsOf = (src) => {
  const out = new Set();
  if (!src) return out;
  for (const m of src.matchAll(EXPORT)) out.add(m[1]);
  for (const m of src.matchAll(EXPORT_LIST))
    for (const part of m[1].split(",")) {
      const name = part.trim().replace(/^type\s+/, "").split(/\s+as\s+/).pop()?.trim();
      if (name) out.add(name);
    }
  return out;
};
const allow = new Set(fs.existsSync(allowPath) ? lines(fs.readFileSync(allowPath, "utf8")).map((l) => l.trim()) : []);
const findings = [];
const info = [];
const add = (kind, key, detail = "") => {
  if (allow.has(`${kind} ${key}`) || allow.has(`${kind} ${key.split("::")[0]}`)) return;
  findings.push(`${kind}\t${key}${detail ? `\t${detail}` : ""}`);
};
const isTest = (f) => /\.(test|browser)\.[cm]?[jt]sx?$/.test(f);
const isCode = (f) => /\.[cm]?[jt]sx?$/.test(f) && !f.endsWith(".gen.ts") && !f.includes("/generated/");

const forkAdded = new Set(lines(git("diff", "--name-only", "--no-renames", "--diff-filter=A", base, fork)));
const forkChanged = lines(git("diff", "--name-only", "--no-renames", base, fork));
const upChanged = new Set(lines(git("diff", "--name-only", "--no-renames", base, upstream)));

for (const f of forkAdded) if (!fs.existsSync(f)) add("LOST_FILE", f);

for (const f of forkChanged) {
  const target = disk(f);
  if (isTest(f)) {
    const forkSrc = show(fork, f);
    const baseSrc = show(base, f);
    const forkT = titles(forkSrc);
    const baseT = titles(baseSrc);
    const targetT = titles(target);
    const upT = upChanged.has(f) ? titles(show(upstream, f)) : baseT;
    for (const [t, idx] of forkT) {
      if (targetT.has(t)) continue;
      if (!baseT.has(t)) add("LOST_TEST", `${f}::${t}`);
      else if (block(baseSrc, baseT.get(t)) !== block(forkSrc, idx))
        add("DROPPED_FORK_TEST", `${f}::${t}`, "base test the fork rewrote; upstream deleted it");
      else info.push(`UPSTREAM_DROPPED\t${f}::${t}${upT.has(t) ? "\t(upstream still has it: merge dropped it)" : ""}`);
    }
  } else if (isCode(f) && upChanged.has(f) && !forkAdded.has(f)) {
    const forkE = exportsOf(show(fork, f));
    const baseE = exportsOf(show(base, f));
    const targetE = exportsOf(target);
    for (const e of forkE) if (!baseE.has(e) && !targetE.has(e)) add("LOST_EXPORT", `${f}::${e}`);
  }
}
const forkChangedSet = new Set(forkChanged);
for (const [, file] of manifest) {
  if (fs.existsSync(file)) continue;
  // A base test the fork never touched that upstream deleted is upstream's call.
  if (!forkChangedSet.has(file) && show(base, file) !== null) info.push(`UPSTREAM_DROPPED_FILE\t${file}`);
  else add("MISSING", file);
}

fs.writeFileSync(path.join(outDir, "static-findings.txt"), findings.join("\n") + (findings.length ? "\n" : ""));
fs.writeFileSync(path.join(outDir, "static-info.txt"), info.join("\n") + (info.length ? "\n" : ""));
const count = (k) => findings.filter((l) => l.startsWith(k + "\t")).length;
console.log(`static: LOST_FILE=${count("LOST_FILE")} LOST_TEST=${count("LOST_TEST")} DROPPED_FORK_TEST=${count("DROPPED_FORK_TEST")} LOST_EXPORT=${count("LOST_EXPORT")} MISSING=${count("MISSING")} UPSTREAM_DROPPED(info)=${info.length}`);
if (findings.length) console.log(findings.slice(0, 200).join("\n") + (findings.length > 200 ? `\n... ${findings.length - 200} more in static-findings.txt` : ""));
process.exit(findings.length ? 1 : 0);
EOF

status=0
if [ "$static" = 1 ]; then
  echo "== static check"
  node "$ANALYZER" static "$FORK_REF" "$BASE_REF" "$UPSTREAM_REF" "$MANIFEST" "$ALLOW" "$OUT" || status=1
fi

if [ "$tests" = 1 ]; then
  if [ "$install" = 1 ]; then
    echo "== bun install --frozen-lockfile"
    bun install --frozen-lockfile >"$OUT/install.log" 2>&1 || { echo "install failed, see $OUT/install.log" >&2; exit 2; }
  fi
  [ -d node_modules ] || { echo "node_modules missing; rerun with --install" >&2; exit 2; }
  node "$ANALYZER" select "$FORK_REF" "$BASE_REF" "$UPSTREAM_REF" "$MANIFEST" "$ALLOW" "$OUT" "$browser" ${features[@]+"${features[@]}"} >"$OUT/selection.txt" || exit 2
  if [ ${#packages[@]} -gt 0 ]; then
    awk -F'\t' -v keep=" ${packages[*]} " 'index(keep, " " $1 " ")' "$OUT/selection.txt" >"$OUT/selection.filtered" \
      && mv "$OUT/selection.filtered" "$OUT/selection.txt"
  fi
  reports=()
  for pkg in $(cut -f1 "$OUT/selection.txt" | sort -u); do
    key="${pkg//\//__}"
    for kind in unit browser; do
      if [ "$kind" = unit ]; then
        awk -F'\t' -v p="$pkg" '$1==p && $2 !~ /\.browser\.tsx?$/ {print $2}' "$OUT/selection.txt" >"$OUT/files.txt"
      else
        awk -F'\t' -v p="$pkg" '$1==p && $2 ~ /\.browser\.tsx?$/ {print $2}' "$OUT/selection.txt" >"$OUT/files.txt"
      fi
      [ -s "$OUT/files.txt" ] || continue
      echo "== $pkg ($kind): $(wc -l <"$OUT/files.txt" | tr -d ' ') test files, chunks of $CHUNK"
      # One vitest process per chunk: a single process over hundreds of server files
      # dies without a report on a 16 GB Mac.
      split -l "$CHUNK" "$OUT/files.txt" "$OUT/chunk-${key}-${kind}-"
      for chunk in "$OUT"/chunk-"${key}"-"${kind}"-*; do
        name="$(basename "$chunk")"
        report="$OUT/${name}.json"
        args=(run --reporter=dot --reporter=json --outputFile="$report")
        case "$pkg:$kind" in
          apps/server:unit) args+=(--maxWorkers=1 --no-file-parallelism) ;;
          apps/web:unit) args+=(--sequence.shuffle) ;;
          apps/web:browser) args+=(--config vitest.browser.config.ts) ;;
        esac
        # shellcheck disable=SC2046
        (cd "$pkg" && bun x vitest "${args[@]}" $(cat "$chunk")) >"$OUT/${name}.log" 2>&1
        code=$?
        [ "$code" = 0 ] || echo "   $name: vitest exit $code (log: $OUT/${name}.log)"
        reports+=("$report")
      done
      rm -f "$OUT/files.txt"
    done
  done
  echo "== results by feature"
  node "$ANALYZER" report "$FORK_REF" "$BASE_REF" "$UPSTREAM_REF" "$MANIFEST" "$ALLOW" "$OUT" ${reports[@]+"${reports[@]}"} || status=1
  # A package whose vitest crashed before writing a report is a failure too.
  for r in ${reports[@]+"${reports[@]}"}; do
    [ -s "$r" ] || { echo "NO REPORT: ${r%.json} (vitest crashed; files: ${r%.json}, log: ${r%.json}.log)"; status=1; }
  done
fi

[ "$status" = 0 ] && echo "OK: no fork regression detected" || echo "FAIL: see $OUT"
exit "$status"
