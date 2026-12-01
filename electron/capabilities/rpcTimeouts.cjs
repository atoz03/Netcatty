"use strict";

const { CAPABILITY_SURFACES, PERMISSION_MODES, RPC_TIMEOUT_DEFAULTS } = require("./constants.cjs");
const { getCapabilityByRpcMethod } = require("./registry.cjs");
const { requiresApprovalInConfirmMode } = require("./policy.cjs");

const {
  DEFAULT_RPC_TIMEOUT_MS,
  DEFAULT_OPERATION_TIMEOUT_MS,
  RPC_TIMEOUT_BUFFER_MS,
  DEFAULT_APPROVAL_TIMEOUT_MS,
  BULK_EXEC_EXTRA_MS,
  FLEET_DEFAULT_WAIT_SEC,
  FLEET_MAX_WAIT_SEC,
  FLEET_WAIT_EXTRA_MS,
  FLEET_FILES_TIMEOUT_MS,
} = RPC_TIMEOUT_DEFAULTS;

/** Fleet RPCs carry their own wait budget instead of the terminal command timeout. */
function resolveFleetRpcTimeoutMs(capabilityId, params, defaultRpcTimeoutMs) {
  if (capabilityId === "fleet.files") return Math.max(defaultRpcTimeoutMs, FLEET_FILES_TIMEOUT_MS);
  if (capabilityId === "fleet.hosts") return Math.max(defaultRpcTimeoutMs, 60_000);
  const requested = Number(params?.waitSec);
  const waitSec = Number.isFinite(requested) && requested >= 0
    ? Math.min(FLEET_MAX_WAIT_SEC, requested)
    : FLEET_DEFAULT_WAIT_SEC;
  return Math.max(defaultRpcTimeoutMs, waitSec * 1000 + FLEET_WAIT_EXTRA_MS);
}

function isLongRunningRpcMethod(method, surface = CAPABILITY_SURFACES.BUILTIN) {
  const capability = getCapabilityByRpcMethod(method, surface);
  return Boolean(capability?.policy.longRunning);
}

function isApprovalWaitRpcMethod(method, surface, permissionMode) {
  if (permissionMode !== PERMISSION_MODES.CONFIRM) return false;
  const capability = getCapabilityByRpcMethod(method, surface);
  return requiresApprovalInConfirmMode(capability, surface);
}

function resolveRpcTimeoutMs(
  method,
  {
    surface = CAPABILITY_SURFACES.BUILTIN,
    bridgeCommandTimeoutMs = null,
    bridgePermissionMode = null,
    bridgeApprovalTimeoutMs = null,
    defaultOperationTimeoutMs = DEFAULT_OPERATION_TIMEOUT_MS,
    defaultApprovalTimeoutMs = DEFAULT_APPROVAL_TIMEOUT_MS,
    defaultRpcTimeoutMs = DEFAULT_RPC_TIMEOUT_MS,
    timeoutBufferMs = RPC_TIMEOUT_BUFFER_MS,
    params = null,
  } = {},
) {
  const capabilityId = getCapabilityByRpcMethod(method, surface)?.id;
  if (typeof capabilityId === "string" && capabilityId.startsWith("fleet.")) {
    return resolveFleetRpcTimeoutMs(capabilityId, params, defaultRpcTimeoutMs);
  }
  // Bulk starts validate every target (shell probes) before anything runs.
  const bulkExtraMs = capabilityId === "terminal.executeBulk" || capabilityId === "terminal.startBulk"
    ? BULK_EXEC_EXTRA_MS
    : 0;
  const operationTimeoutMs = isLongRunningRpcMethod(method, surface)
    ? (Number.isFinite(bridgeCommandTimeoutMs) && bridgeCommandTimeoutMs > 0
      ? bridgeCommandTimeoutMs
      : defaultOperationTimeoutMs) + bulkExtraMs
    : 0;

  const approvalTimeoutMs = isApprovalWaitRpcMethod(method, surface, bridgePermissionMode)
    ? (Number.isFinite(bridgeApprovalTimeoutMs) && bridgeApprovalTimeoutMs > 0
      ? bridgeApprovalTimeoutMs
      : defaultApprovalTimeoutMs)
    : 0;

  if (operationTimeoutMs > 0 && approvalTimeoutMs > 0) {
    return Math.max(defaultRpcTimeoutMs, approvalTimeoutMs + operationTimeoutMs + timeoutBufferMs);
  }
  if (operationTimeoutMs > 0) {
    return Math.max(defaultRpcTimeoutMs, operationTimeoutMs + timeoutBufferMs);
  }
  if (approvalTimeoutMs > 0) {
    return Math.max(defaultRpcTimeoutMs, approvalTimeoutMs + timeoutBufferMs);
  }
  return defaultRpcTimeoutMs;
}

module.exports = {
  isLongRunningRpcMethod,
  isApprovalWaitRpcMethod,
  resolveRpcTimeoutMs,
  RPC_TIMEOUT_DEFAULTS,
};
