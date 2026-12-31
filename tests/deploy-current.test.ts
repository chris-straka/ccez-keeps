import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function current(number: number, runs: object[], error = 0, job = "deploy", attempt = 1) {
  const dir = mkdtempSync(join(tmpdir(), "keeps-deploy-"));
  try {
    writeFileSync(join(dir, "gh"), `#!/bin/sh
case "$1 $2 $3 $4 $5" in
  "api -H Cache-Control: no-cache repos/test/keeps/"*"&check=$GITHUB_RUN_NUMBER-$GITHUB_RUN_ATTEMPT-$GITHUB_JOB --jq") ;;
  *) exit 4 ;;
esac
printf "%s" "$HISTORY" | jq -r "$6"
exit "$STATUS"
`, { mode: 0o700 });
    const result = Bun.spawnSync([join(import.meta.dir, "../cli/deploy-current.sh")], {
      env: {
        PATH: dir + ":/usr/bin:/bin",
        HISTORY: JSON.stringify({ workflow_runs: runs }),
        STATUS: String(error),
        GITHUB_REPOSITORY: "test/keeps",
        GITHUB_RUN_NUMBER: String(number),
        GITHUB_JOB: job,
        GITHUB_RUN_ATTEMPT: String(attempt),
      },
    });
    return [result.exitCode, result.stdout.toString().trim()];
  } finally {
    rmSync(dir, { recursive: true });
  }
}

const push = { event: "push", head_branch: "main", head_sha: "same", run_number: 1 };
const rename = { ...push, event: "workflow_dispatch", run_number: 2 };
const later = { ...rename, run_number: 3 };

test("a delayed push or same-commit refresh cannot undo a newer Flash ID", () => {
  expect(current(1, [push], 0, "test-web")).toEqual([0, "current=true"]);
  expect(current(1, [rename, push])).toEqual([0, "current=false"]);
  expect(current(2, [rename, later, push])).toEqual([0, "current=false"]);
  expect(current(3, [rename, later, push])).toEqual([0, "current=true"]);
  expect(current(3, [rename, later, push], 0, "deploy", 2)).toEqual([0, "current=true"]);
});

test("only production events supersede deployment", () => {
  const pr = { ...later, event: "pull_request" };
  const other = { ...later, head_branch: "other" };
  expect(current(2, [pr, other, rename])).toEqual([0, "current=true"]);
  expect(current(2, [{ ...later, event: "push" }, rename])).toEqual([0, "current=false"]);
});

test("missing, incomplete, or unavailable run metadata cannot authorize deployment", () => {
  for (const result of [current(1, []), current(2, [push]), current(1, [push], 22)]) {
    expect(result[0]).not.toBe(0);
    expect(result[1]).toBe("");
  }
});
