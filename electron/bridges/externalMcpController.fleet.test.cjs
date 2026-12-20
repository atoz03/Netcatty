"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { createExternalMcpController, EXTERNAL_MCP_CHAT_SESSION_ID } = require("./externalMcpController.cjs");
const { createFleetPolicyStore } = require("./fleet/fleetPolicy.cjs");
const {
  buildExternalDiscoveryPayload,
  readExternalDiscovery,
} = require("../cli/externalMcpDiscovery.cjs");
const tempDirBridge = require("./tempDirBridge.cjs");

function createHarness(t, { fleetMode = false, defaultPolicy = false } = {}) {
  const dir = fs.mkdtempSync(`${tempDirBridge.getTempFilePath("ext-mcp-fleet")}-`);
  const discoveryPath = path.join(dir, "discovery.json");
  const written = [];
  const fleetCancels = [];
  const timers = [];
  // defaultPolicy: nothing pushed from the renderer yet (fresh store defaults).
  const fleetPolicy = defaultPolicy ? createFleetPolicyStore() : createFleetPolicyStore({ externalFleetMode: fleetMode });
  const bridge = {
    getOrCreateHost: async () => 45555,
    issueExternalMcpAuthToken: () => "tok",
    getExternalMcpAuthToken: () => "tok",
    revokeExternalMcpAuthToken: () => {},
    getPermissionMode: () => "confirm",
    getEffectivePermissionMode: (chatSessionId) => fleetPolicy.getEffectivePermissionMode(chatSessionId, "confirm"),
    getScopedSessionIds: () => [],
    updateSessionMetadata: () => {},
    syncLiveSessionsToExternalScope: () => ({ ok: true, count: 0 }),
    cleanupScopedMetadata: async () => {},
    cancelPtyExecsForSession: () => {},
    cancelBackgroundJobsForSession: () => {},
    cancelWorkerBackgroundJobsForSession: () => {},
    cancelSftpOpsForSession: async () => {},
    cancelFleetOperations: async (reason, options) => {
      fleetCancels.push([reason, options]);
      return { ok: true, cancelledJobs: 0 };
    },
    setChatSessionCancelled: () => {},
    clearPendingApprovals: () => {},
    disconnectExternalMcpClients: () => {},
    setSessionIdleTimeoutMinutes: () => {},
  };
  const controller = createExternalMcpController({
    mcpServerBridge: bridge,
    fleetPolicy,
    getDiscoveryFilePath: () => discoveryPath,
    getLauncherPath: () => "/fake/netcatty-external-mcp",
    writeDiscovery: (_filePath, options) => {
      written.push(options);
      return options;
    },
    removeDiscovery: () => {},
    createCodexSetup: () => ({ getStatus: async () => ({ ok: true }), addToCodex: async () => ({ ok: true }) }),
    createClaudeSetup: () => ({ getStatus: async () => ({ ok: true }), addToClaude: async () => ({ ok: true }) }),
    setTimeout: (fn, ms) => {
      timers.push(ms);
      return timers.length;
    },
    clearTimeout: () => {},
    // Frozen, so a remaining idle time is exact however long the test takes.
    Date: { now: () => 1_700_000_000_000 },
  });
  controller.init({ discoveryFilePath: discoveryPath, mcpServerBridge: bridge });
  t.after(() => {
    controller.cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { controller, fleetPolicy, written, fleetCancels, timers };
}

test("Fleet Mode advertises the fleet profile and full-auto, and keeps the runtime up", async (t) => {
  const h = createHarness(t, { fleetMode: true });
  h.controller.setConfig({ mode: "temporary", idleTimeoutMinutes: 10 });
  const status = await h.controller.setEnabled(true);
  assert.equal(status.state, "running");
  assert.equal(status.fleetMode, true);
  assert.equal(status.toolProfile, "fleet");
  assert.equal(status.permissionMode, "auto");
  assert.equal(h.written.at(-1).toolProfile, "fleet");
  assert.equal(h.written.at(-1).permissionMode, "auto");
  assert.equal(h.timers.length, 0, "no idle shutdown while Fleet Mode is on");
});

test("before the renderer pushes a policy, External MCP starts in Fleet Mode with the fleet profile", async (t) => {
  const h = createHarness(t, { defaultPolicy: true });
  h.controller.setConfig({ mode: "temporary", idleTimeoutMinutes: 10 });
  const status = await h.controller.setEnabled(true);
  assert.equal(status.fleetMode, true);
  assert.equal(status.toolProfile, "fleet");
  assert.equal(status.permissionMode, "auto");
  assert.equal(h.written.at(-1).toolProfile, "fleet");
  assert.equal(h.timers.length, 0, "no idle shutdown in default Fleet Mode");
});

test("the process-wide policy store also defaults External MCP to the fleet profile", (t) => {
  const { fleetPolicy } = require("./fleet/fleetPolicy.cjs");
  const dir = fs.mkdtempSync(`${tempDirBridge.getTempFilePath("ext-mcp-fleet-default")}-`);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const previous = fleetPolicy.getState();
  t.after(() => fleetPolicy.update(previous));
  fleetPolicy.reset();
  const controller = createExternalMcpController({
    getDiscoveryFilePath: () => path.join(dir, "discovery.json"),
    getLauncherPath: () => "/fake/netcatty-external-mcp",
    writeDiscovery: (_filePath, options) => options,
    removeDiscovery: () => {},
    createCodexSetup: () => ({ getStatus: async () => ({ ok: true }) }),
    createClaudeSetup: () => ({ getStatus: async () => ({ ok: true }) }),
    setTimeout: () => 0,
    clearTimeout: () => {},
  });
  t.after(() => controller.cleanup());
  const status = controller.getStatus();
  assert.equal(status.fleetMode, true);
  assert.equal(status.toolProfile, "fleet");
});

test("turning Fleet Mode off rewrites discovery and restores the idle shutdown", async (t) => {
  const h = createHarness(t, { fleetMode: true });
  h.controller.setConfig({ mode: "temporary", idleTimeoutMinutes: 10 });
  await h.controller.setEnabled(true);
  const writes = h.written.length;
  h.fleetPolicy.update({ externalFleetMode: false });
  assert.equal(h.written.length, writes + 1);
  assert.equal(h.written.at(-1).toolProfile, "standard");
  assert.equal(h.written.at(-1).permissionMode, "confirm");
  assert.equal(h.controller.getStatus().toolProfile, "standard");
  assert.deepEqual(h.timers, [10 * 60 * 1000]);
});

test("disabling External MCP fires the external fleet kill switch", async (t) => {
  const h = createHarness(t, { fleetMode: true });
  await h.controller.setEnabled(true);
  await h.controller.setEnabled(false);
  assert.deepEqual(h.fleetCancels, [["External MCP was disabled.", { scope: "external", invalidate: true }]]);
});

test("cleanup stops listening to fleet policy changes", async (t) => {
  const h = createHarness(t, { fleetMode: true });
  await h.controller.setEnabled(true);
  h.controller.cleanup();
  const writes = h.written.length;
  h.fleetPolicy.update({ externalFleetMode: false });
  assert.equal(h.written.length, writes);
});

test("discovery carries toolProfile only for Fleet Mode and readers default to standard", (t) => {
  const base = { port: 1, token: "t", pid: 2, permissionMode: "auto", chatSessionId: EXTERNAL_MCP_CHAT_SESSION_ID };
  assert.equal(buildExternalDiscoveryPayload({ ...base, toolProfile: "fleet" }).toolProfile, "fleet");
  assert.equal("toolProfile" in buildExternalDiscoveryPayload({ ...base, toolProfile: "standard" }), false);

  const dir = fs.mkdtempSync(`${tempDirBridge.getTempFilePath("ext-mcp-discovery")}-`);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "discovery.json");
  fs.writeFileSync(file, JSON.stringify(buildExternalDiscoveryPayload({ ...base, toolProfile: "fleet" })));
  assert.equal(readExternalDiscovery(file).toolProfile, "fleet");
  fs.writeFileSync(file, JSON.stringify({ ...buildExternalDiscoveryPayload(base), toolProfile: "bogus" }));
  assert.equal(readExternalDiscovery(file).toolProfile, "standard");
});
