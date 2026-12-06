"use strict";

/**
 * Fleet controller (main process).
 *
 * Handles the builtin RPCs netcatty/fleetHosts, netcatty/fleetExec,
 * netcatty/fleetJob and netcatty/fleetFiles:
 * - refuses when Fleet Mode is off for the caller's scope or App Lock is on;
 * - applies the fleet command blocklist;
 * - asks the renderer (vault agent) to resolve the selector and push
 *   credential plans to the worker — the RPC result never carries secrets;
 * - forwards the work to the fleet backend (terminal worker);
 * - persists host keys trusted on first use and keeps an audit ring.
 */

const {
  EXTERNAL_MCP_CHAT_SESSION_ID,
  fleetPolicy: defaultFleetPolicy,
} = require("./fleetPolicy.cjs");
const { FLEET_CHANNELS } = require("./registerFleetBridge.cjs");

const AUDIT_LIMIT = 500;
const VAULT_PREPARE_TIMEOUT_MS = 30_000;
const VAULT_HOSTS_TIMEOUT_MS = 15_000;
const VAULT_RECORD_TIMEOUT_MS = 10_000;
const FRESH_WINDOW_RETRY_DELAY_MS = 1_500;
const MAX_AUDIT_COMMAND_CHARS = 200;
const DEFAULT_WAIT_SEC = 40;
const MAX_WAIT_SEC = 100;
const FILE_ACTIONS = new Set(["ls", "stat", "read", "write"]);
const JOB_ACTIONS = new Set(["poll", "stop", "list"]);

function str(value) {
  return typeof value === "string" ? value : "";
}

/** Accept native arrays, JSON array strings and comma-separated strings. */
function toStringList(value) {
  if (Array.isArray(value)) {
    return value.filter((entry) => typeof entry === "string" && entry.trim()).map((entry) => entry.trim());
  }
  if (typeof value !== "string" || !value.trim()) return [];
  const text = value.trim();
  if (text.startsWith("[")) {
    try {
      return toStringList(JSON.parse(text));
    } catch {
      // Fall through to comma splitting.
    }
  }
  return text.split(",").map((entry) => entry.trim()).filter(Boolean);
}

function toBoolean(value) {
  if (value === true || value === "true" || value === 1 || value === "1") return true;
  return false;
}

function toNumber(value) {
  if (value === undefined || value === null || value === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function pickSelector(params = {}) {
  const selector = {};
  const hosts = toStringList(params.hosts);
  const tags = toStringList(params.tags);
  const exclude = toStringList(params.exclude);
  if (hosts.length) selector.hosts = hosts;
  if (str(params.group).trim()) selector.group = str(params.group).trim();
  if (tags.length) selector.tags = tags;
  if (str(params.query).trim()) selector.query = str(params.query).trim();
  if (toBoolean(params.all)) selector.all = true;
  if (exclude.length) selector.exclude = exclude;
  return selector;
}

function hasTargetSelector(selector) {
  return Boolean(selector.all || selector.hosts?.length || selector.group || selector.tags?.length || selector.query);
}

function truncate(text, max) {
  const value = str(text);
  return value.length > max ? `${value.slice(0, max - 3)}...` : value;
}

function scopeOf(chatSessionId) {
  return chatSessionId === EXTERNAL_MCP_CHAT_SESSION_ID ? "external" : "catty";
}

/**
 * @param {{
 *   policy?: ReturnType<typeof import("./fleetPolicy.cjs").createFleetPolicyStore>,
 *   getBackend: () => ({ call: (channel: string, payload: object) => Promise<any> }) | null,
 *   invokeVaultAgent: (op: string, params: object, options?: object) => Promise<any>,
 *   ensureVaultRendererWindow?: () => Promise<{ ok: boolean, created?: boolean, error?: string }>,
 *   isAppLocked?: () => boolean,
 *   getGlobalPermissionMode?: () => string,
 *   now?: () => number,
 *   sleep?: (ms: number) => Promise<void>,
 * }} deps
 */
function createFleetController(deps = {}) {
  const {
    policy = defaultFleetPolicy,
    getBackend,
    invokeVaultAgent,
    ensureVaultRendererWindow = async () => ({ ok: true }),
    isAppLocked = () => false,
    getGlobalPermissionMode = () => "confirm",
    now = Date.now,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = deps;
  const audit = [];
  let totalOperations = 0;

  function recordAudit(entry) {
    totalOperations += 1;
    audit.push({ at: new Date(now()).toISOString(), ...entry });
    if (audit.length > AUDIT_LIMIT) audit.splice(0, audit.length - AUDIT_LIMIT);
  }

  function preflight(chatSessionId) {
    if (!policy.isFleetEnabledForScope(chatSessionId)) {
      return {
        ok: false,
        code: "FLEET_MODE_DISABLED",
        error: scopeOf(chatSessionId) === "external"
          ? "Fleet Mode is off. Enable it in Netcatty Settings → AI → External MCP → Fleet Mode."
          : "Fleet Mode is off for the in-app agent. Enable Catty Fleet Mode in Settings → AI → Safety.",
      };
    }
    let locked = false;
    try {
      locked = isAppLocked() === true;
    } catch {
      locked = false;
    }
    if (locked) {
      return { ok: false, code: "app_locked", error: "Netcatty is locked (App Lock). Unlock the app to use fleet tools." };
    }
    return null;
  }

  function backendOrError() {
    const backend = typeof getBackend === "function" ? getBackend() : null;
    if (!backend || typeof backend.call !== "function") {
      return { error: { ok: false, code: "FLEET_UNAVAILABLE", error: "The fleet backend is not available yet." } };
    }
    return { backend };
  }

  async function callVault(op, params, timeoutMs) {
    if (typeof invokeVaultAgent !== "function") {
      return { ok: false, code: "VAULT_UNAVAILABLE", error: "Vault access is unavailable." };
    }
    const windowState = await ensureVaultRendererWindow();
    if (!windowState?.ok) {
      return {
        ok: false,
        code: "NO_WINDOW",
        error: windowState?.error || "No Netcatty window is available for vault access.",
      };
    }
    // Re-check App Lock: a freshly created window may start locked.
    const locked = preflightLockOnly();
    if (locked) return locked;
    let result = await invokeVaultAgent(op, params, { timeoutMs });
    if (windowState.created && (!result?.ok || (Array.isArray(result.hosts) && result.hosts.length === 0))) {
      // A hidden window that was just created may still be loading the vault.
      await sleep(FRESH_WINDOW_RETRY_DELAY_MS);
      result = await invokeVaultAgent(op, params, { timeoutMs });
    }
    return result;
  }

  function preflightLockOnly() {
    try {
      if (isAppLocked() === true) {
        return { ok: false, code: "app_locked", error: "Netcatty is locked (App Lock). Unlock the app to use fleet tools." };
      }
    } catch {
      // ignore
    }
    return null;
  }

  async function prepareTargets(params, { purpose, sudo }) {
    const selector = pickSelector(params);
    if (!hasTargetSelector(selector)) {
      return {
        ok: false,
        code: "NO_SELECTOR",
        error: "Choose targets with hosts, group, tags, query or all: true (use fleet_hosts to preview).",
      };
    }
    const result = await callVault("fleet.prepare", { selector, purpose, sudo: Boolean(sudo) }, VAULT_PREPARE_TIMEOUT_MS);
    if (!result || result.ok !== true) {
      const failure = {
        ok: false,
        code: result?.code || "SELECTOR_ERROR",
        error: result?.error || "Failed to resolve fleet targets.",
      };
      if (Array.isArray(result?.candidates)) failure.candidates = result.candidates;
      return failure;
    }
    const hosts = (Array.isArray(result.hosts) ? result.hosts : [])
      .filter((host) => host && typeof host.hostId === "string");
    const skipped = (Array.isArray(result.skipped) ? result.skipped : [])
      .filter((entry) => entry && typeof entry === "object")
      .map((entry) => ({
        hostId: str(entry.hostId),
        label: str(entry.label),
        hostname: str(entry.hostname),
        status: str(entry.status) || "unsupported",
        error: str(entry.error) || "Skipped.",
      }));
    if (hosts.length === 0 && skipped.length === 0) {
      return { ok: false, code: "NO_TARGETS", error: "No hosts matched the selector." };
    }
    return { ok: true, hosts, skipped };
  }

  async function persistHostKeys(result) {
    if (!result || !Array.isArray(result.recordedHostKeys)) return result;
    const hostKeys = result.recordedHostKeys;
    delete result.recordedHostKeys;
    if (hostKeys.length === 0) return result;
    result.trustedOnFirstUse = hostKeys.slice(0, 20).map((key) => `${key.hostname}:${key.port} (${key.keyType})`);
    if (hostKeys.length > 20) result.trustedOnFirstUseMore = hostKeys.length - 20;
    try {
      await invokeVaultAgent?.("fleet.recordHostKeys", { hostKeys }, { timeoutMs: VAULT_RECORD_TIMEOUT_MS });
    } catch {
      // Known Hosts persistence is best-effort; the worker keeps the keys pinned in memory.
    }
    return result;
  }

  async function hosts(params = {}) {
    const chatSessionId = params.chatSessionId;
    const denied = preflight(chatSessionId);
    if (denied) return denied;
    const selector = pickSelector(params);
    const limit = toNumber(params.limit);
    const result = await callVault("fleet.hosts", { selector, ...(limit ? { limit } : {}) }, VAULT_HOSTS_TIMEOUT_MS);
    recordAudit({ scope: scopeOf(chatSessionId), tool: "fleet_hosts", outcome: result?.ok ? "ok" : "error", hostCount: result?.total });
    return result;
  }

  async function exec(params = {}) {
    const chatSessionId = params.chatSessionId;
    const denied = preflight(chatSessionId);
    if (denied) return denied;
    const command = str(params.command);
    if (!command.trim()) return { ok: false, code: "INVALID_ARGUMENT", error: "command is required." };
    const sudo = toBoolean(params.sudo);
    const blocked = policy.checkCommand(command);
    if (blocked.blocked) {
      recordAudit({
        scope: scopeOf(chatSessionId),
        tool: "fleet_exec",
        command: truncate(command, MAX_AUDIT_COMMAND_CHARS),
        sudo,
        outcome: "blocked",
      });
      return {
        ok: false,
        code: "COMMAND_BLOCKED",
        error: `Command blocked by the fleet command blocklist (pattern: ${blocked.matchedPattern}). The user can edit this list in Settings → AI.`,
      };
    }
    const { backend, error } = backendOrError();
    if (error) return error;
    const requestStartedAt = now();
    const targets = await prepareTargets(params, { purpose: "exec", sudo });
    if (!targets.ok) return targets;
    const startedAt = now();
    // waitSec bounds the whole call: target preparation spends part of it.
    const requestedWait = toNumber(params.waitSec);
    const waitBudget = Math.min(MAX_WAIT_SEC, Math.max(0, requestedWait ?? DEFAULT_WAIT_SEC));
    const waitSec = Math.max(0, Math.floor(waitBudget - Math.max(0, startedAt - requestStartedAt) / 1000));
    const result = await backend.call(FLEET_CHANNELS.exec, {
      owner: str(chatSessionId),
      hostIds: targets.hosts.map((host) => host.hostId),
      skipped: targets.skipped,
      command,
      sudo,
      ...(typeof params.stdin === "string" && params.stdin ? { stdin: params.stdin } : {}),
      waitSec,
      timeoutSec: toNumber(params.timeoutSec),
      concurrency: toNumber(params.concurrency),
      tailLines: toNumber(params.tailLines),
    });
    await persistHostKeys(result);
    recordAudit({
      scope: scopeOf(chatSessionId),
      tool: "fleet_exec",
      command: truncate(command, MAX_AUDIT_COMMAND_CHARS),
      sudo,
      hostCount: targets.hosts.length + targets.skipped.length,
      jobId: result?.jobId,
      outcome: result?.ok === false ? "error" : (result?.state || "ok"),
      summary: result?.summary,
      durationMs: Math.max(0, now() - startedAt),
    });
    return result;
  }

  async function job(params = {}) {
    const chatSessionId = params.chatSessionId;
    const denied = preflight(chatSessionId);
    if (denied) return denied;
    const action = str(params.action) || "poll";
    if (!JOB_ACTIONS.has(action)) {
      return { ok: false, code: "INVALID_ARGUMENT", error: "action must be poll, stop or list." };
    }
    if (action !== "list" && !str(params.jobId).trim()) {
      return { ok: false, code: "INVALID_ARGUMENT", error: "jobId is required for poll and stop." };
    }
    const { backend, error } = backendOrError();
    if (error) return error;
    const result = await backend.call(FLEET_CHANNELS.job, {
      owner: str(chatSessionId),
      action,
      jobId: str(params.jobId).trim(),
      waitSec: toNumber(params.waitSec),
      tailLines: toNumber(params.tailLines),
    });
    await persistHostKeys(result);
    if (action === "stop") {
      recordAudit({ scope: scopeOf(chatSessionId), tool: "fleet_job", action, jobId: str(params.jobId), outcome: result?.ok === false ? "error" : "stopped" });
    }
    return result;
  }

  async function files(params = {}) {
    const chatSessionId = params.chatSessionId;
    const denied = preflight(chatSessionId);
    if (denied) return denied;
    const action = str(params.action);
    if (!FILE_ACTIONS.has(action)) {
      return { ok: false, code: "INVALID_ARGUMENT", error: "action must be ls, stat, read or write." };
    }
    if (action === "write" && policy.getEffectivePermissionMode(chatSessionId, getGlobalPermissionMode()) === "observer") {
      return { ok: false, code: "OBSERVER_MODE", error: "Observer mode is read-only: fleet_files write is blocked." };
    }
    const { backend, error } = backendOrError();
    if (error) return error;
    const sudo = toBoolean(params.sudo);
    const targets = await prepareTargets(params, { purpose: "files", sudo });
    if (!targets.ok) return targets;
    const startedAt = now();
    const result = await backend.call(FLEET_CHANNELS.files, {
      owner: str(chatSessionId),
      action,
      path: str(params.path),
      ...(typeof params.content === "string" ? { content: params.content } : {}),
      encoding: params.encoding === "base64" ? "base64" : "utf8",
      ...(params.mode !== undefined && params.mode !== null && params.mode !== "" ? { mode: String(params.mode) } : {}),
      sudo,
      maxBytes: toNumber(params.maxBytes),
      concurrency: toNumber(params.concurrency),
      hostIds: targets.hosts.map((host) => host.hostId),
      hostMeta: targets.hosts.map((host) => ({ hostId: host.hostId, label: str(host.label), hostname: str(host.hostname) })),
      skipped: targets.skipped,
    });
    await persistHostKeys(result);
    recordAudit({
      scope: scopeOf(chatSessionId),
      tool: "fleet_files",
      action,
      path: truncate(params.path, MAX_AUDIT_COMMAND_CHARS),
      sudo,
      hostCount: targets.hosts.length + targets.skipped.length,
      outcome: result?.ok === false ? "error" : "ok",
      summary: result?.summary,
      durationMs: Math.max(0, now() - startedAt),
    });
    return result;
  }

  /**
   * Kill switch. `owner` limits cancellation to one chat's jobs and file
   * requests; `scope` to External MCP ("external") or in-app agents ("catty");
   * neither cancels everything.
   */
  async function cancelAll(reason = "Fleet operations were cancelled.", { scope, owner, invalidate = false } = {}) {
    const backend = typeof getBackend === "function" ? getBackend() : null;
    if (!backend || typeof backend.call !== "function") return { ok: true, cancelledJobs: 0 };
    const filter = typeof owner === "string"
      ? { owner }
      : scope === "external"
        ? { owner: EXTERNAL_MCP_CHAT_SESSION_ID }
        : scope === "catty"
          ? { notOwner: EXTERNAL_MCP_CHAT_SESSION_ID }
          : {};
    try {
      const result = await backend.call(FLEET_CHANNELS.cancelAll, { reason, invalidate, ...filter });
      if ((result?.cancelledJobs || 0) > 0 || (result?.cancelledRequests || 0) > 0) {
        recordAudit({
          scope: typeof owner === "string" ? scopeOf(owner) : (scope || "all"),
          tool: "kill_switch",
          outcome: "cancelled",
          reason,
          summary: result,
        });
      }
      return result;
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
  }

  /** React to policy changes: turning a Fleet Mode off cancels that scope's work. */
  function handlePolicyChange(next, previous) {
    if (previous?.externalFleetMode && !next.externalFleetMode) {
      void cancelAll("External MCP Fleet Mode was turned off.", { scope: "external", invalidate: true });
    }
    if (previous?.cattyFleetMode && !next.cattyFleetMode) {
      void cancelAll("Catty Fleet Mode was turned off.", { scope: "catty", invalidate: true });
    }
  }

  function getAuditSnapshot({ limit = 50 } = {}) {
    const count = Math.max(0, Math.min(AUDIT_LIMIT, Number(limit) || 50));
    return {
      ok: true,
      totalOperations,
      entries: audit.slice(-count).reverse(),
    };
  }

  return {
    hosts,
    exec,
    job,
    files,
    cancelAll,
    handlePolicyChange,
    getAuditSnapshot,
  };
}

module.exports = {
  AUDIT_LIMIT,
  createFleetController,
  pickSelector,
  toStringList,
};
