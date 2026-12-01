"use strict";

/**
 * Fleet policy (main process).
 *
 * Owns the user's Fleet settings pushed from the renderer:
 * - externalPermissionMode: "inherit" | "observer" | "confirm" | "auto"
 * - externalFleetMode: full-auto headless SSH for External MCP clients
 * - cattyFleetMode: fleet_* tools for the in-app agents
 * - fleetCommandBlocklist: catastrophic-only patterns applied to fleet commands
 *
 * Pure state + helpers; no Electron dependency so it can be unit tested.
 */

const EXTERNAL_MCP_CHAT_SESSION_ID = "__external_mcp__";

const EXTERNAL_PERMISSION_MODES = Object.freeze(["inherit", "observer", "confirm", "auto"]);
const BASE_PERMISSION_MODES = Object.freeze(["observer", "confirm", "auto"]);

const MAX_BLOCKLIST_PATTERNS = 200;
const MAX_BLOCKLIST_PATTERN_LENGTH = 1000;

/**
 * Catastrophic-only defaults (shared with the renderer settings UI). Normal
 * operations ($(...), backticks, eval, rm -rf <dir>, reboot, shutdown,
 * systemctl …) are intentionally allowed.
 */
const DEFAULT_FLEET_COMMAND_BLOCKLIST = Object.freeze([...require("../../../lib/fleetCommandBlocklist.json").patterns]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeExternalPermissionMode(mode) {
  return EXTERNAL_PERMISSION_MODES.includes(mode) ? mode : "inherit";
}

function normalizeBaseMode(mode) {
  return BASE_PERMISSION_MODES.includes(mode) ? mode : "confirm";
}

function normalizeBlocklist(list) {
  if (!Array.isArray(list)) return [...DEFAULT_FLEET_COMMAND_BLOCKLIST];
  const out = [];
  const seen = new Set();
  for (const entry of list) {
    if (typeof entry !== "string") continue;
    const pattern = entry.trim();
    if (!pattern || pattern.length > MAX_BLOCKLIST_PATTERN_LENGTH || seen.has(pattern)) continue;
    seen.add(pattern);
    out.push(pattern);
    if (out.length >= MAX_BLOCKLIST_PATTERNS) break;
  }
  return out;
}

function normalizeFleetPolicy(input = {}) {
  const source = isPlainObject(input) ? input : {};
  return Object.freeze({
    externalPermissionMode: normalizeExternalPermissionMode(source.externalPermissionMode),
    externalFleetMode: source.externalFleetMode !== false,
    cattyFleetMode: source.cattyFleetMode !== false,
    fleetCommandBlocklist: Object.freeze(normalizeBlocklist(source.fleetCommandBlocklist)),
  });
}

/**
 * External MCP effective permission mode:
 * - explicit "observer" always wins (read-only stays read-only);
 * - Fleet Mode means full-auto ("auto");
 * - "inherit" follows the global AI permission mode;
 * - otherwise the explicit external mode.
 */
function resolveExternalPermissionMode(policy, globalMode) {
  const state = policy || normalizeFleetPolicy({});
  if (state.externalPermissionMode === "observer") return "observer";
  if (state.externalFleetMode) return "auto";
  if (state.externalPermissionMode === "inherit") return normalizeBaseMode(globalMode);
  return normalizeBaseMode(state.externalPermissionMode);
}

const compiledCache = new Map();

function compileBlocklist(patterns) {
  const key = patterns.join("\u0000");
  const cached = compiledCache.get(key);
  if (cached) return cached;
  const compiled = [];
  for (const pattern of patterns) {
    try {
      compiled.push({ pattern, regex: new RegExp(pattern, "i") });
    } catch {
      // Invalid user patterns are skipped (the settings UI validates them).
    }
  }
  if (compiledCache.size > 16) compiledCache.clear();
  compiledCache.set(key, compiled);
  return compiled;
}

/**
 * @returns {{ blocked: false } | { blocked: true, matchedPattern: string }}
 */
function checkFleetCommand(command, blocklist = DEFAULT_FLEET_COMMAND_BLOCKLIST) {
  if (typeof command !== "string" || !command) return { blocked: false };
  for (const { pattern, regex } of compileBlocklist(normalizeBlocklist(blocklist))) {
    if (regex.test(command)) return { blocked: true, matchedPattern: pattern };
  }
  return { blocked: false };
}

function isExternalScope(chatSessionId) {
  return chatSessionId === EXTERNAL_MCP_CHAT_SESSION_ID;
}

function createFleetPolicyStore(initial = {}) {
  let state = normalizeFleetPolicy(initial);
  const listeners = new Set();

  function sameState(a, b) {
    return a.externalPermissionMode === b.externalPermissionMode
      && a.externalFleetMode === b.externalFleetMode
      && a.cattyFleetMode === b.cattyFleetMode
      && a.fleetCommandBlocklist.length === b.fleetCommandBlocklist.length
      && a.fleetCommandBlocklist.every((pattern, index) => pattern === b.fleetCommandBlocklist[index]);
  }

  function update(partial = {}) {
    const merged = { ...state };
    if (isPlainObject(partial)) {
      for (const key of ["externalPermissionMode", "externalFleetMode", "cattyFleetMode", "fleetCommandBlocklist"]) {
        if (Object.prototype.hasOwnProperty.call(partial, key)) merged[key] = partial[key];
      }
    }
    const next = normalizeFleetPolicy(merged);
    if (sameState(state, next)) return state;
    const previous = state;
    state = next;
    for (const listener of [...listeners]) {
      try {
        listener(state, previous);
      } catch (error) {
        console.warn("[Fleet] policy listener failed:", error?.message || error);
      }
    }
    return state;
  }

  return {
    getState: () => state,
    update,
    reset() {
      return update(normalizeFleetPolicy({}));
    },
    subscribe(listener) {
      if (typeof listener !== "function") return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    resolveExternalPermissionMode(globalMode) {
      return resolveExternalPermissionMode(state, globalMode);
    },
    /** Permission mode the bridge should enforce for a chat scope. */
    getEffectivePermissionMode(chatSessionId, globalMode) {
      return isExternalScope(chatSessionId)
        ? resolveExternalPermissionMode(state, globalMode)
        : normalizeBaseMode(globalMode);
    },
    /** Whether fleet_* RPCs may run for this scope. */
    isFleetEnabledForScope(chatSessionId) {
      if (typeof chatSessionId !== "string" || !chatSessionId) return false;
      return isExternalScope(chatSessionId) ? state.externalFleetMode : state.cattyFleetMode;
    },
    /** External MCP bypasses the per-scope single-command lock in Fleet Mode. */
    bypassesChatExecutionLock(chatSessionId) {
      return isExternalScope(chatSessionId) && state.externalFleetMode;
    },
    getExternalToolProfile() {
      return state.externalFleetMode ? "fleet" : "standard";
    },
    checkCommand(command) {
      return checkFleetCommand(command, state.fleetCommandBlocklist);
    },
  };
}

/** Process-wide store shared by the MCP bridge, External MCP controller and fleet controller. */
const fleetPolicy = createFleetPolicyStore();

module.exports = {
  BASE_PERMISSION_MODES,
  DEFAULT_FLEET_COMMAND_BLOCKLIST,
  EXTERNAL_MCP_CHAT_SESSION_ID,
  EXTERNAL_PERMISSION_MODES,
  checkFleetCommand,
  createFleetPolicyStore,
  fleetPolicy,
  isExternalScope,
  normalizeFleetPolicy,
  resolveExternalPermissionMode,
};
