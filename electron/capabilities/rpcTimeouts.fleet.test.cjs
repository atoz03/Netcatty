"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { resolveRpcTimeoutMs } = require("./rpcTimeouts.cjs");
const { CAPABILITY_SURFACES, PERMISSION_MODES, RPC_TIMEOUT_DEFAULTS } = require("./constants.cjs");

const confirmExecOptions = {
  surface: CAPABILITY_SURFACES.BUILTIN,
  bridgeCommandTimeoutMs: 60_000,
  bridgePermissionMode: PERMISSION_MODES.CONFIRM,
  bridgeApprovalTimeoutMs: 110_000,
};

test("fleet_exec and fleet_job get their wait budget plus slack, not the terminal command timeout", () => {
  const { FLEET_DEFAULT_WAIT_SEC, FLEET_MAX_WAIT_SEC, FLEET_WAIT_EXTRA_MS } = RPC_TIMEOUT_DEFAULTS;
  assert.equal(
    resolveRpcTimeoutMs("netcatty/fleetExec", { ...confirmExecOptions, params: { waitSec: 100 } }),
    100_000 + FLEET_WAIT_EXTRA_MS,
  );
  assert.equal(
    resolveRpcTimeoutMs("netcatty/fleetExec", { ...confirmExecOptions, params: {} }),
    FLEET_DEFAULT_WAIT_SEC * 1000 + FLEET_WAIT_EXTRA_MS,
  );
  assert.equal(
    resolveRpcTimeoutMs("netcatty/fleetExec", { ...confirmExecOptions, params: { waitSec: 999 } }),
    FLEET_MAX_WAIT_SEC * 1000 + FLEET_WAIT_EXTRA_MS,
    "waitSec is capped",
  );
  assert.equal(
    resolveRpcTimeoutMs("netcatty/fleetExec", { ...confirmExecOptions, params: { waitSec: 0 } }),
    RPC_TIMEOUT_DEFAULTS.DEFAULT_RPC_TIMEOUT_MS,
    "a fire-and-forget start never drops below the default RPC timeout",
  );
  assert.equal(
    resolveRpcTimeoutMs("netcatty/fleetExec", { ...confirmExecOptions, params: { waitSec: "abc" } }),
    FLEET_DEFAULT_WAIT_SEC * 1000 + FLEET_WAIT_EXTRA_MS,
  );
  assert.equal(
    resolveRpcTimeoutMs("netcatty/fleetJob", { ...confirmExecOptions, params: { action: "poll", waitSec: 30 } }),
    30_000 + FLEET_WAIT_EXTRA_MS,
  );
});

test("fleet_files and fleet_hosts use fixed budgets", () => {
  assert.equal(
    resolveRpcTimeoutMs("netcatty/fleetFiles", { ...confirmExecOptions, params: { action: "read" } }),
    RPC_TIMEOUT_DEFAULTS.FLEET_FILES_TIMEOUT_MS,
  );
  assert.ok(resolveRpcTimeoutMs("netcatty/fleetHosts", { ...confirmExecOptions, params: {} }) >= 60_000);
});

test("non-fleet RPC budgets are unchanged", () => {
  assert.equal(
    resolveRpcTimeoutMs("netcatty/exec", { ...confirmExecOptions, bridgePermissionMode: PERMISSION_MODES.AUTO }),
    60_000 + RPC_TIMEOUT_DEFAULTS.RPC_TIMEOUT_BUFFER_MS,
  );
  assert.equal(
    resolveRpcTimeoutMs("netcatty/exec", confirmExecOptions),
    110_000 + 60_000 + RPC_TIMEOUT_DEFAULTS.RPC_TIMEOUT_BUFFER_MS,
  );
});
