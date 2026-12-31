import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Stub the GitHub CLI. The hook receives only model names, never API keys.
function hook(env: Record<string, string>, flash = "deepseek-next-flash") {
  const dir = mkdtempSync(join(tmpdir(), "keeps-hook-"));
  try {
    writeFileSync(join(dir, "gh"), `#!/bin/bash
case "$1 $2" in
  "variable list") echo "$CURRENT"; exit "$READ_STATUS" ;;
  "variable set") echo "set $3 $7"; exit "$WRITE_STATUS" ;;
  "run list") echo "$RUN" ;;
  "run view") echo "$DEPLOYED" ;;
  "workflow run") echo "$*"; exit "$DISPATCH_STATUS" ;;
  *) exit 3 ;;
esac
`, { mode: 0o700 });
    const out = Bun.spawnSync(
      [join(import.meta.dir, "../cli/sync-title-model.sh"), flash, "deepseek-future-pro"],
      { env: { PATH: dir, READ_STATUS: "0", WRITE_STATUS: "0", DISPATCH_STATUS: "0", ...env } },
    );
    return [out.exitCode, out.stdout.toString().trim()];
  } finally {
    rmSync(dir, { recursive: true });
  }
}

const current = { CURRENT: "deepseek-next-flash\t2026-12-30T12:00:00Z" };
const dispatch = "workflow run deploy.yml -R github.com/chris-straka/ccez-keeps --ref main -f title_model_only=true";

test("publishes only Flash and dispatches from main when it changes", () => {
  expect(hook({})).toEqual([0, `set DEEPSEEK_FLASH_MODEL deepseek-next-flash\n${dispatch}`]);
  expect(hook({ ...current, RUN: "done" })).toEqual([0, ""]);
  expect(hook({ ...current, RUN: "123", DEPLOYED: "true" })).toEqual([0, ""]);
});

test("retries a missing or failed deployment without rewriting the variable", () => {
  expect(hook({ ...current, RUN: "missing" })).toEqual([0, dispatch]);
  expect(hook({ ...current, RUN: "123", DEPLOYED: "false" })).toEqual([0, dispatch]);
  expect(hook({ ...current, RUN: "missing", DISPATCH_STATUS: "9" })[0]).toBe(9);
});

test("does not deploy on invalid names or failed GitHub reads and writes", () => {
  expect(hook({}, "deepseek/commandcode")).toEqual([2, ""]);
  expect(hook({ READ_STATUS: "4" })).toEqual([4, ""]);
  expect(hook({ WRITE_STATUS: "5" })).toEqual([5, "set DEEPSEEK_FLASH_MODEL deepseek-next-flash"]);
});
