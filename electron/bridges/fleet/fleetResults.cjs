"use strict";

/**
 * Fleet per-host result classification, identical-output grouping and
 * response size budgeting. Pure helpers shared by the worker service and the
 * main-process controller.
 */

const { tailText, splitGroupBudget } = require("../mcpServerBridge/execBulk.cjs");

const FLEET_STATUS = Object.freeze({
  OK: "ok",
  NONZERO: "nonzero",
  TIMEOUT: "timeout",
  UNREACHABLE: "unreachable",
  AUTH_FAILED: "auth_failed",
  AUTH_INTERACTIVE_REQUIRED: "auth_interactive_required",
  HOST_KEY_CHANGED: "host_key_changed",
  SUDO_FAILED: "sudo_failed",
  SUDO_PASSWORD_REQUIRED: "sudo_password_required",
  CANCELLED: "cancelled",
  UNSUPPORTED: "unsupported",
  /** Background job still running (only reported by job polls). */
  RUNNING: "running",
  /** Anything unexpected inside the exec machinery. */
  ERROR: "error",
});

const FINAL_STATUSES = new Set(Object.values(FLEET_STATUS).filter((status) => status !== FLEET_STATUS.RUNNING));

const DEFAULT_MAX_RESPONSE_CHARS = 48 * 1024;
const DEFAULT_TAIL_LINES = 100;
const MAX_TAIL_LINES = 2000;
const MAX_GROUP_OUTPUT_CHARS = 16 * 1024;
const MIN_GROUP_OUTPUT_CHARS = 256;
const MAX_LISTED_HOSTS_PER_GROUP = 200;

const UNREACHABLE_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "EPIPE",
]);

/**
 * Classify a dial (connect/auth) failure.
 * @param {unknown} error
 * @param {{ hostKeyChanged?: boolean, interactiveRequired?: boolean, cancelled?: boolean }} flags
 */
function classifyDialError(error, flags = {}) {
  const message = String(error?.message || error || "Connection failed");
  if (flags.cancelled) return { status: FLEET_STATUS.CANCELLED, error: "Cancelled before the connection was established." };
  if (flags.hostKeyChanged) {
    return {
      status: FLEET_STATUS.HOST_KEY_CHANGED,
      error: "The host key changed since it was trusted. Fleet never accepts changed host keys; verify the server and update Known Hosts in Netcatty.",
    };
  }
  if (flags.interactiveRequired) {
    return {
      status: FLEET_STATUS.AUTH_INTERACTIVE_REQUIRED,
      error: "Authentication needs interactive input (passphrase, OTP or another prompt). Connect once in a Netcatty tab or save the missing secret in the vault.",
    };
  }
  if (error?.code && UNREACHABLE_CODES.has(error.code)) {
    return { status: FLEET_STATUS.UNREACHABLE, error: message };
  }
  if (error?.level === "client-authentication" || /authentication|auth methods|permission denied/i.test(message)) {
    return { status: FLEET_STATUS.AUTH_FAILED, error: message };
  }
  if (/host key|host denied|verification failed/i.test(message)) {
    return { status: FLEET_STATUS.UNREACHABLE, error: message };
  }
  if (/abort|cancel/i.test(message)) {
    return { status: FLEET_STATUS.CANCELLED, error: message };
  }
  return { status: FLEET_STATUS.UNREACHABLE, error: message };
}

function normalizeTailLines(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_TAIL_LINES;
  return Math.min(MAX_TAIL_LINES, Math.floor(parsed));
}

function hostDisplayNames(entries) {
  const counts = new Map();
  for (const entry of entries) {
    const base = entry.label || entry.hostname || entry.hostId || "host";
    counts.set(base, (counts.get(base) || 0) + 1);
  }
  return entries.map((entry) => {
    const base = entry.label || entry.hostname || entry.hostId || "host";
    return counts.get(base) > 1 && entry.hostId ? `${base} [${entry.hostId}]` : base;
  });
}

function buildGroups(entries, names) {
  const groupsByKey = new Map();
  const counts = {};
  entries.forEach((entry, index) => {
    const status = entry.status || FLEET_STATUS.ERROR;
    counts[status] = (counts[status] || 0) + 1;
    const normalized = {
      status,
      exitCode: Number.isInteger(entry.exitCode) ? entry.exitCode : null,
      stdout: typeof entry.stdout === "string" ? entry.stdout : "",
      stderr: typeof entry.stderr === "string" ? entry.stderr : "",
      error: typeof entry.error === "string" ? entry.error : "",
      sourceTruncated: entry.outputTruncated === true,
    };
    // When the ring buffer already dropped the head of the output, equal tails
    // cannot prove equal results: keep such hosts in their own group.
    const key = JSON.stringify([
      normalized.status,
      normalized.exitCode,
      normalized.stdout,
      normalized.stderr,
      normalized.error,
      normalized.sourceTruncated ? entry.hostId || index : null,
    ]);
    let group = groupsByKey.get(key);
    if (!group) {
      group = { normalized, hosts: [] };
      groupsByKey.set(key, group);
    }
    group.hosts.push(names[index]);
  });
  return { groups: [...groupsByKey.values()], counts };
}

function renderGroups(groups, { tailLines, perGroupChars, maxHostsPerGroup }) {
  return groups.map(({ normalized, hosts }) => {
    const outLines = tailText(normalized.stdout, tailLines, Infinity);
    const errLines = tailText(normalized.stderr, tailLines, Infinity);
    const { stdoutChars, stderrChars } = splitGroupBudget(outLines.text.length, errLines.text.length, perGroupChars);
    const outCut = tailText(outLines.text, Infinity, stdoutChars);
    const errCut = tailText(errLines.text, Infinity, stderrChars);
    const omittedLines = outLines.omittedLines + outCut.omittedLines + errLines.omittedLines + errCut.omittedLines;
    const truncated = normalized.sourceTruncated || outLines.truncated || outCut.truncated
      || errLines.truncated || errCut.truncated;
    const listed = hosts.slice(0, maxHostsPerGroup);
    const group = {
      status: normalized.status,
      hostCount: hosts.length,
      hosts: listed,
    };
    if (hosts.length > listed.length) group.moreHosts = hosts.length - listed.length;
    if (normalized.exitCode !== null) group.exitCode = normalized.exitCode;
    if (outCut.text) group.stdout = outCut.text;
    if (errCut.text) group.stderr = errCut.text;
    if (normalized.error) group.error = normalized.error;
    if (truncated) group.truncated = true;
    if (omittedLines > 0) group.omittedLines = omittedLines;
    return group;
  });
}

/**
 * Group identical per-host results and keep the response under a size budget.
 *
 * @param {Array<{ hostId?: string, label?: string, hostname?: string, status: string,
 *   exitCode?: number|null, stdout?: string, stderr?: string, error?: string,
 *   outputTruncated?: boolean }>} entries
 * @param {{ tailLines?: number, maxResponseChars?: number }} [options]
 */
function groupFleetResults(entries, options = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const tailLines = normalizeTailLines(options.tailLines);
  const maxResponseChars = Number.isFinite(options.maxResponseChars) && options.maxResponseChars > 1024
    ? options.maxResponseChars
    : DEFAULT_MAX_RESPONSE_CHARS;
  const names = hostDisplayNames(list);
  const { groups, counts } = buildGroups(list, names);
  const groupCount = Math.max(1, groups.length);

  let perGroupChars = Math.min(
    MAX_GROUP_OUTPUT_CHARS,
    Math.max(MIN_GROUP_OUTPUT_CHARS, Math.floor((maxResponseChars * 0.8) / groupCount)),
  );
  let maxHostsPerGroup = MAX_LISTED_HOSTS_PER_GROUP;
  let rendered = renderGroups(groups, { tailLines, perGroupChars, maxHostsPerGroup });
  let responseTruncated = false;
  // Shrink output budgets (then host lists) until the JSON fits the budget.
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const size = JSON.stringify(rendered).length;
    if (size <= maxResponseChars) break;
    responseTruncated = true;
    if (perGroupChars > 64) {
      perGroupChars = Math.max(64, Math.floor(perGroupChars / 2));
    } else if (maxHostsPerGroup > 5) {
      maxHostsPerGroup = Math.max(5, Math.floor(maxHostsPerGroup / 2));
    } else {
      // Last resort: drop output text entirely; keep statuses and counts.
      rendered = rendered.map((group) => {
        const { stdout: _stdout, stderr: _stderr, ...rest } = group;
        return { ...rest, truncated: true };
      });
      break;
    }
    rendered = renderGroups(groups, { tailLines, perGroupChars, maxHostsPerGroup });
  }

  const summary = { total: list.length };
  for (const [status, count] of Object.entries(counts)) summary[status] = count;
  const result = { summary, groups: rendered };
  if (responseTruncated) result.responseTruncated = true;
  return result;
}

function isFinalStatus(status) {
  return FINAL_STATUSES.has(status);
}

module.exports = {
  DEFAULT_MAX_RESPONSE_CHARS,
  DEFAULT_TAIL_LINES,
  FLEET_STATUS,
  MAX_TAIL_LINES,
  classifyDialError,
  groupFleetResults,
  hostDisplayNames,
  isFinalStatus,
  normalizeTailLines,
};
