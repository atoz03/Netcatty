"use strict";

/** @typedef {'builtin' | 'public' | 'cli' | 'global' | 'catty' | 'globalAgent'} CapabilitySurface */
/** @typedef {'implemented' | 'planned'} CapabilityStatus */
/** @typedef {'observer' | 'confirm' | 'auto'} PermissionMode */
/** @typedef {'sidebar' | 'global'} AgentKind */

const CAPABILITY_SURFACES = Object.freeze({
  BUILTIN: "builtin",
  PUBLIC: "public",
  CLI: "cli",
  GLOBAL: "global",
  /** Renderer-local sidebar (Catty) harness tools (no MCP/CLI exposure). */
  CATTY: "catty",
  /** Renderer-local global agent tools (no MCP/CLI exposure). */
  GLOBAL_AGENT: "globalAgent",
});

/** Where in the app an agent runs — orthogonal to RPC/MCP/CLI capability surfaces. */
const AGENT_KINDS = Object.freeze({
  /** Chat side panel (Catty). */
  SIDEBAR: "sidebar",
  /** Future app-wide agent (cross-window / proactive). */
  GLOBAL: "global",
});

const CAPABILITY_STATUS = Object.freeze({
  IMPLEMENTED: "implemented",
  PLANNED: "planned",
});

const PERMISSION_MODES = Object.freeze({
  OBSERVER: "observer",
  CONFIRM: "confirm",
  AUTO: "auto",
});

const RPC_TIMEOUT_DEFAULTS = Object.freeze({
  DEFAULT_RPC_TIMEOUT_MS: 30_000,
  DEFAULT_OPERATION_TIMEOUT_MS: 60_000,
  RPC_TIMEOUT_BUFFER_MS: 5_000,
  DEFAULT_APPROVAL_TIMEOUT_MS: 110_000,
  // terminal_execute_bulk validates every target (shell probes) before it starts the clock.
  BULK_EXEC_EXTRA_MS: 10_000,
  // fleet_exec / fleet_job answer within waitSec; the controller deducts target
  // preparation from that budget, so waitSec + this margin covers the round trip.
  FLEET_DEFAULT_WAIT_SEC: 40,
  FLEET_MAX_WAIT_SEC: 100,
  FLEET_WAIT_EXTRA_MS: 15_000,
  // fleet_files: one SFTP round per host, bounded by the per-host timeout.
  FLEET_FILES_TIMEOUT_MS: 150_000,
});

module.exports = {
  AGENT_KINDS,
  CAPABILITY_SURFACES,
  CAPABILITY_STATUS,
  PERMISSION_MODES,
  RPC_TIMEOUT_DEFAULTS,
};
