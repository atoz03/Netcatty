"use strict";

const { CAPABILITY_STATUS } = require("../constants.cjs");

/**
 * Fleet: headless, vault-wide SSH automation. Every fleet RPC is refused unless
 * Fleet Mode is on for the caller's scope (External MCP or in-app agents), so
 * the capabilities skip the confirm dialog by design; observer mode still
 * blocks fleet_exec, and the fleet controller blocks fleet_files writes.
 *
 * @type {import("../types.cjs").CapabilityDefinition[]}
 */
const FLEET_CAPABILITIES = [
  {
    id: "fleet.hosts",
    domain: "fleet",
    status: CAPABILITY_STATUS.IMPLEMENTED,
    description: "Resolve a fleet selector to saved vault SSH hosts (no secrets).",
    policy: {
      write: false,
      sensitiveRead: false,
      longRunning: false,
      requiresChatSession: true,
      bypassesObserverBlock: false,
      bypassesApproval: true,
      bypassesChatCancel: true,
    },
    surfaces: {
      builtin: { rpcMethod: "netcatty/fleetHosts", mcpTool: "fleet_hosts" },
    },
  },
  {
    id: "fleet.exec",
    domain: "fleet",
    status: CAPABILITY_STATUS.IMPLEMENTED,
    description: "Run a shell command on one or many saved vault SSH hosts in parallel.",
    policy: {
      write: true,
      sensitiveRead: false,
      longRunning: true,
      requiresChatSession: true,
      bypassesObserverBlock: false,
      bypassesApproval: true,
      bypassesChatCancel: false,
    },
    surfaces: {
      builtin: { rpcMethod: "netcatty/fleetExec", mcpTool: "fleet_exec" },
    },
  },
  {
    id: "fleet.job",
    domain: "fleet",
    status: CAPABILITY_STATUS.IMPLEMENTED,
    description: "Poll, stop or list background fleet jobs.",
    policy: {
      write: true,
      sensitiveRead: false,
      longRunning: false,
      requiresChatSession: true,
      bypassesObserverBlock: true,
      bypassesApproval: true,
      bypassesChatCancel: true,
    },
    surfaces: {
      builtin: { rpcMethod: "netcatty/fleetJob", mcpTool: "fleet_job" },
    },
  },
  {
    id: "fleet.files",
    domain: "fleet",
    status: CAPABILITY_STATUS.IMPLEMENTED,
    description: "List, stat, read or write one path on one or many saved vault SSH hosts over SFTP.",
    policy: {
      write: true,
      sensitiveRead: false,
      longRunning: false,
      requiresChatSession: true,
      // Reads must work in observer mode; the fleet controller blocks writes there.
      bypassesObserverBlock: true,
      bypassesApproval: true,
      bypassesChatCancel: false,
    },
    surfaces: {
      builtin: { rpcMethod: "netcatty/fleetFiles", mcpTool: "fleet_files" },
    },
  },
];

module.exports = { FLEET_CAPABILITIES };
