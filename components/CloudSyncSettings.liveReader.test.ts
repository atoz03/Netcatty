import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Sync handlers run for seconds while the vault keeps changing. A builder
// closed over the render that started a cycle returns the captured vault again,
// which silently disables the mid-cycle rebase and the migration's
// "changed while publishing" check. Rendering the whole dashboard for this is
// disproportionate, so pin the wiring at the source level.
const dashboard = readFileSync(new URL("./CloudSyncSettings.tsx", import.meta.url), "utf8");
const dialogs = readFileSync(new URL("./cloud-sync/CloudSyncDialogs.tsx", import.meta.url), "utf8");

test("sync dashboard readers and freshness checks go through the latest builder", () => {
  assert.match(dashboard, /onBuildPayloadRef\.current = onBuildPayload;/);
  assert.match(
    dashboard,
    /const buildLatestPayload = useCallback\(\(\) => onBuildPayloadRef\.current\(\), \[\]\);/,
  );
  assert.doesNotMatch(dashboard, /readLiveLocalPayload:\s*onBuildPayload\b/, "no render-scoped live reader");
  assert.equal(
    dashboard.match(/readLiveLocalPayload: buildLatestPayload,/g)?.length,
    2,
    "per-provider sync and keep-local conflict resolution rebase over the newest vault",
  );
  assert.match(dashboard, /buildCurrentPayload: buildLatestPayload,/, "migration freshness check");
  assert.match(
    dashboard,
    /downgradeConvergentSync\(\s*true,[\s\S]{0,300}?await buildLatestPayload\(\);/,
    "downgrade builder doubles as its live reader",
  );
  assert.match(dashboard, /onBuildPayload=\{buildLatestPayload\}/, "dialogs receive the latest builder");
});

test("force push rebases with the dialogs' always-current builder", () => {
  assert.match(dialogs, /readLiveLocalPayload: onBuildPayload,/);
  assert.match(dialogs, /Must read the newest vault on every call/);
});

test("convergent sync runs hand the runtime's apply context straight to the applier", () => {
  // Upstream passes its chat baseline as the applier's third argument, and git
  // merges those wrappers without a conflict. Here that argument is the
  // runtime's SyncApplyContext, so a wrapper silently turns the rebase off.
  for (const [name, source] of [["dashboard", dashboard], ["dialogs", dialogs]] as const) {
    assert.doesNotMatch(source, /onApplyConvergentPayload\(/, `${name} must not wrap the applier`);
    assert.equal(source.match(/applyConvergentPayload: onApplyConvergentPayload,/g)?.length, 2, name);
  }
  assert.match(
    dashboard,
    /resolveConvergentConflict\(\s*addressKey,\s*candidateDot,\s*onApplyConvergentPayload,\s*\)/,
  );
  assert.match(dashboard, /return localPayload;\s*\},\s*onApplyConvergentPayload,\s*\);/, "downgrade");
});

test("applies that replace the vault still say which chats existed beforehand", () => {
  assert.match(dashboard, /onApplyPayload\(portableRemote, \{ aiSessionBaseline \}\)/, "use cloud version");
  assert.match(
    dashboard,
    /onApplyPayload\(historyPreview\.payload, \{\s*aiSessionBaseline: collectAiSessionsForSync\(\) \?\? \[\],/,
    "restore a cloud revision",
  );
});
