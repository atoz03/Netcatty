"use strict";

/**
 * fleet_files: ls / stat / read / write on one or many hosts over pooled SSH
 * transports. `sudo: true` uses the existing sudo SFTP helper with the stored
 * login password (never returned, never logged).
 */

const { isUtf8 } = require("node:buffer");
const { FLEET_STATUS, hostDisplayNames } = require("./fleetResults.cjs");
const { createSemaphore } = require("./fleetService.cjs");

const FILE_LIMITS = Object.freeze({
  defaultReadBytes: 16 * 1024,
  maxReadBytes: 1024 * 1024,
  maxWriteBytes: 4 * 1024 * 1024,
  maxListEntries: 500,
  maxHostsPerRequest: 500,
  defaultConcurrency: 16,
  maxConcurrency: 64,
  sftpOpenTimeoutMs: 20_000,
  hostTimeoutMs: 90_000,
  maxResponseChars: 48 * 1024,
});

const FILE_ACTIONS = Object.freeze(["ls", "stat", "read", "write"]);
const MAX_GROUP_CONTENT_CHARS = 64 * 1024;
const MIN_GROUP_CONTENT_CHARS = 128;

function str(value) {
  return typeof value === "string" ? value : "";
}

function fleetError(status, message) {
  const error = new Error(message || status);
  error.fleetStatus = status;
  return error;
}

function sftpCall(invoke) {
  return new Promise((resolve, reject) => {
    try {
      invoke((error, value) => (error ? reject(error) : resolve(value)));
    } catch (error) {
      reject(error);
    }
  });
}

function fileTypeFromMode(mode) {
  const kind = Number(mode) & 0o170000;
  if (kind === 0o040000) return "dir";
  if (kind === 0o100000) return "file";
  if (kind === 0o120000) return "link";
  return "other";
}

function formatMode(mode) {
  return (Number(mode) & 0o7777).toString(8).padStart(4, "0");
}

function formatTime(seconds) {
  const value = Number(seconds);
  return Number.isFinite(value) && value > 0 ? new Date(value * 1000).toISOString() : undefined;
}

function parseMode(value) {
  if (value === undefined || value === null || value === "") return null;
  const text = String(value).trim();
  if (!/^[0-7]{3,4}$/.test(text)) return undefined;
  return parseInt(text, 8);
}

function looksBinary(buffer) {
  if (buffer.includes(0)) return true;
  if (typeof isUtf8 !== "function") return false;
  // A read cut at maxBytes may split one multi-byte character at the end.
  for (let trim = 0; trim <= Math.min(3, buffer.length); trim += 1) {
    if (isUtf8(buffer.subarray(0, buffer.length - trim))) return false;
  }
  return true;
}

function classifySftpError(error) {
  const code = error?.code;
  // SFTP status codes: 2 no such file, 3 permission denied.
  if (code === 2 || code === "ENOENT") return { status: FLEET_STATUS.ERROR, error: `No such file or directory: ${error?.message || ""}`.trim() };
  if (code === 3 || code === "EACCES") return { status: FLEET_STATUS.ERROR, error: `Permission denied (use sudo: true for root-owned paths): ${error?.message || ""}`.trim() };
  return { status: error?.fleetStatus || FLEET_STATUS.ERROR, error: error?.message || "SFTP operation failed." };
}

async function listDirectory(sftp, path) {
  const list = await sftpCall((cb) => sftp.readdir(path, cb));
  const entries = (Array.isArray(list) ? list : [])
    .map((item) => ({
      name: item.filename,
      type: fileTypeFromMode(item.attrs?.mode),
      size: Number(item.attrs?.size) || 0,
      mode: formatMode(item.attrs?.mode),
      mtime: formatTime(item.attrs?.mtime),
    }))
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
  const truncated = entries.length > FILE_LIMITS.maxListEntries;
  return { entries: entries.slice(0, FILE_LIMITS.maxListEntries), total: entries.length, ...(truncated ? { truncated } : {}) };
}

async function statPath(sftp, path) {
  const stats = await sftpCall((cb) => sftp.stat(path, cb));
  return {
    type: fileTypeFromMode(stats?.mode),
    size: Number(stats?.size) || 0,
    mode: formatMode(stats?.mode),
    uid: stats?.uid,
    gid: stats?.gid,
    mtime: formatTime(stats?.mtime),
  };
}

async function readHead(sftp, path, maxBytes, encoding) {
  const stats = await sftpCall((cb) => sftp.stat(path, cb));
  if (fileTypeFromMode(stats?.mode) === "dir") throw fleetError(FLEET_STATUS.ERROR, `${path} is a directory (use action "ls").`);
  const handle = await sftpCall((cb) => sftp.open(path, "r", cb));
  const buffer = Buffer.alloc(maxBytes);
  let total = 0;
  try {
    while (total < maxBytes) {
      const bytesRead = await new Promise((resolve, reject) => {
        sftp.read(handle, buffer, total, maxBytes - total, total, (error, count) => (
          error ? reject(error) : resolve(Number(count) || 0)
        ));
      });
      if (!bytesRead) break;
      total += bytesRead;
    }
  } finally {
    await sftpCall((cb) => sftp.close(handle, cb)).catch(() => {});
  }
  const data = buffer.subarray(0, total);
  const size = Number(stats?.size) || total;
  const binary = encoding === "base64" || looksBinary(data);
  return {
    encoding: binary ? "base64" : "utf8",
    content: binary ? data.toString("base64") : data.toString("utf8"),
    bytes: total,
    size,
    ...(size > total ? { truncated: true } : {}),
  };
}

async function writeContent(sftp, path, content, encoding, mode) {
  const buffer = encoding === "base64" ? Buffer.from(content, "base64") : Buffer.from(content, "utf8");
  if (buffer.length > FILE_LIMITS.maxWriteBytes) {
    throw fleetError(FLEET_STATUS.ERROR, `content is larger than ${FILE_LIMITS.maxWriteBytes} bytes.`);
  }
  await sftpCall((cb) => sftp.writeFile(path, buffer, mode !== null ? { mode } : {}, cb));
  if (mode !== null) await sftpCall((cb) => sftp.chmod(path, mode, cb));
  return { bytes: buffer.length };
}

function renderFileGroups(groups, action, contentBudget, maxEntries, maxHosts) {
  return groups.map(({ status, error, data, hosts }) => {
    const listed = hosts.slice(0, maxHosts);
    const group = { status, hostCount: hosts.length, hosts: listed };
    if (hosts.length > listed.length) group.moreHosts = hosts.length - listed.length;
    if (error) group.error = error;
    if (data && action === "read") {
      const content = data.content.length > contentBudget ? data.content.slice(0, contentBudget) : data.content;
      Object.assign(group, {
        encoding: data.encoding,
        size: data.size,
        content,
        ...(data.truncated || content.length < data.content.length ? { truncated: true } : {}),
      });
    } else if (data && action === "ls") {
      const entries = data.entries.slice(0, maxEntries);
      Object.assign(group, {
        total: data.total,
        entries,
        ...(data.truncated || entries.length < data.entries.length ? { truncated: true } : {}),
      });
    } else if (data) {
      Object.assign(group, data);
    }
    return group;
  });
}

/** Group identical per-host file results and keep the response under budget. */
function groupFileResults(action, entries, maxResponseChars = FILE_LIMITS.maxResponseChars) {
  const names = hostDisplayNames(entries);
  const byKey = new Map();
  const summary = { total: entries.length };
  entries.forEach((entry, index) => {
    summary[entry.status] = (summary[entry.status] || 0) + 1;
    const key = JSON.stringify([entry.status, entry.error || "", entry.data ?? null]);
    let group = byKey.get(key);
    if (!group) {
      group = { status: entry.status, error: entry.error || "", data: entry.data ?? null, hosts: [] };
      byKey.set(key, group);
    }
    group.hosts.push(names[index]);
  });
  const groups = [...byKey.values()];
  let contentBudget = Math.min(
    MAX_GROUP_CONTENT_CHARS,
    Math.max(MIN_GROUP_CONTENT_CHARS, Math.floor((maxResponseChars * 0.8) / Math.max(1, groups.length))),
  );
  let maxEntries = FILE_LIMITS.maxListEntries;
  let maxHosts = 200;
  let rendered = renderFileGroups(groups, action, contentBudget, maxEntries, maxHosts);
  let responseTruncated = false;
  for (let attempt = 0; attempt < 16 && JSON.stringify(rendered).length > maxResponseChars; attempt += 1) {
    responseTruncated = true;
    if (contentBudget > 64 && action === "read") contentBudget = Math.floor(contentBudget / 2);
    else if (maxEntries > 10 && action === "ls") maxEntries = Math.floor(maxEntries / 2);
    else if (maxHosts > 5) maxHosts = Math.floor(maxHosts / 2);
    else break;
    rendered = renderFileGroups(groups, action, contentBudget, maxEntries, maxHosts);
  }
  return { summary, groups: rendered, ...(responseTruncated ? { responseTruncated: true } : {}) };
}

/**
 * @param {{
 *   service: ReturnType<import("./fleetService.cjs").createFleetService>,
 *   openSftp: (sshClient: object, options: object) => Promise<object|null>,
 *   closeSftp: (channel: object) => void,
 *   connectSudoSftp?: (sshClient: object, password: string) => Promise<object>,
 *   setTimeoutFn?: typeof setTimeout,
 *   clearTimeoutFn?: typeof clearTimeout,
 * }} deps
 */
function createFleetFiles(deps) {
  const {
    service,
    openSftp,
    closeSftp,
    connectSudoSftp = null,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
  } = deps;
  const activeControllers = new Map();

  async function openChannel(transport, plan, sudo, signal) {
    if (!sudo) {
      const channel = await openSftp(transport.conn, { timeoutMs: FILE_LIMITS.sftpOpenTimeoutMs, signal });
      if (!channel) throw fleetError(FLEET_STATUS.UNSUPPORTED, "SFTP is not available on this host.");
      return channel;
    }
    if (typeof connectSudoSftp !== "function") {
      throw fleetError(FLEET_STATUS.UNSUPPORTED, "Sudo SFTP is not available in this runtime.");
    }
    const password = plan.getSudoPassword();
    try {
      return await connectSudoSftp(transport.conn, password || "");
    } catch (error) {
      throw fleetError(
        password ? FLEET_STATUS.SUDO_FAILED : FLEET_STATUS.SUDO_PASSWORD_REQUIRED,
        plan.scrub(error?.message || "sudo SFTP failed."),
      );
    }
  }

  async function perform(action, sftp, request) {
    switch (action) {
      case "ls":
        return listDirectory(sftp, request.path);
      case "stat":
        return statPath(sftp, request.path);
      case "read":
        return readHead(sftp, request.path, request.maxBytes, request.encoding);
      case "write":
        return writeContent(sftp, request.path, request.content, request.encoding, request.mode);
      default:
        throw fleetError(FLEET_STATUS.ERROR, `Unknown action ${action}`);
    }
  }

  function withTimeout(promise, ms, onTimeout) {
    let timer = null;
    return Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeoutFn(() => {
          onTimeout?.();
          reject(fleetError(FLEET_STATUS.TIMEOUT, `Timed out after ${Math.round(ms / 1000)}s.`));
        }, ms);
      }),
    ]).finally(() => clearTimeoutFn(timer));
  }

  /** Rejects as soon as `signal` aborts, even if `promise` is stuck on the wire. */
  function raceAbort(promise, signal) {
    if (signal.aborted) return Promise.reject(signal.reason || new Error("Cancelled."));
    let onAbort = null;
    return Promise.race([
      promise,
      new Promise((_, reject) => {
        onAbort = () => reject(signal.reason || new Error("Cancelled."));
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]).finally(() => signal.removeEventListener("abort", onAbort));
  }

  async function runOnHost(hostId, request, signal) {
    const hostController = new AbortController();
    const forwardAbort = () => hostController.abort(signal.reason);
    signal.addEventListener("abort", forwardAbort, { once: true });
    // Closing the SFTP channel fails any request still waiting on the wire, so a
    // cancel or timeout also releases the host's channel slot and lease.
    let openChannelRef = null;
    const closeOpenChannel = () => {
      const channel = openChannelRef;
      openChannelRef = null;
      if (!channel) return;
      try {
        closeSftp(channel);
      } catch {
        // ignore
      }
    };
    hostController.signal.addEventListener("abort", closeOpenChannel, { once: true });
    try {
      const work = service.withHostTransport(hostId, hostController.signal, async ({ transport, plan }) => {
        const channel = await openChannel(transport, plan, request.sudo, hostController.signal);
        openChannelRef = channel;
        if (hostController.signal.aborted) closeOpenChannel();
        try {
          const result = await perform(request.action, channel, request);
          if (request.action === "read" && result?.encoding === "utf8") {
            result.content = plan.scrub(result.content);
          }
          return result;
        } finally {
          closeOpenChannel();
        }
      });
      work.catch(() => {});
      const data = await withTimeout(
        raceAbort(work, hostController.signal),
        FILE_LIMITS.hostTimeoutMs,
        () => hostController.abort(fleetError(FLEET_STATUS.TIMEOUT, `Timed out after ${Math.round(FILE_LIMITS.hostTimeoutMs / 1000)}s.`)),
      );
      return { status: FLEET_STATUS.OK, data: request.action === "write" ? { bytes: data.bytes } : data };
    } catch (error) {
      if (signal.aborted) return { status: FLEET_STATUS.CANCELLED, error: "Cancelled." };
      return classifySftpError(error);
    } finally {
      signal.removeEventListener("abort", forwardAbort);
      hostController.signal.removeEventListener("abort", closeOpenChannel);
    }
  }

  function parseRequest(payload = {}) {
    const action = str(payload.action);
    if (!FILE_ACTIONS.includes(action)) {
      return { ok: false, code: "INVALID_ARGUMENT", error: `action must be one of ${FILE_ACTIONS.join(", ")}.` };
    }
    const path = str(payload.path).trim();
    if (!path) return { ok: false, code: "INVALID_ARGUMENT", error: "path is required." };
    if (path.includes("\0")) return { ok: false, code: "INVALID_ARGUMENT", error: "path is invalid." };
    const encoding = payload.encoding === "base64" ? "base64" : "utf8";
    const mode = parseMode(payload.mode);
    if (mode === undefined) return { ok: false, code: "INVALID_ARGUMENT", error: "mode must be an octal string such as \"0644\"." };
    if (action === "write" && typeof payload.content !== "string") {
      return { ok: false, code: "INVALID_ARGUMENT", error: "content is required for write." };
    }
    const hostIds = [...new Set((Array.isArray(payload.hostIds) ? payload.hostIds : [])
      .filter((id) => typeof id === "string" && id.trim())
      .map((id) => id.trim()))];
    if (hostIds.length > FILE_LIMITS.maxHostsPerRequest) {
      return { ok: false, code: "TOO_MANY_HOSTS", error: `At most ${FILE_LIMITS.maxHostsPerRequest} hosts per request.` };
    }
    const maxBytesRaw = Number(payload.maxBytes);
    const maxBytes = Number.isFinite(maxBytesRaw) && maxBytesRaw > 0
      ? Math.min(FILE_LIMITS.maxReadBytes, Math.floor(maxBytesRaw))
      : FILE_LIMITS.defaultReadBytes;
    const concurrencyRaw = Number(payload.concurrency);
    const concurrency = Number.isFinite(concurrencyRaw) && concurrencyRaw >= 1
      ? Math.min(FILE_LIMITS.maxConcurrency, Math.floor(concurrencyRaw))
      : FILE_LIMITS.defaultConcurrency;
    return {
      ok: true,
      action,
      path,
      encoding,
      mode,
      content: str(payload.content),
      sudo: payload.sudo === true,
      hostIds,
      maxBytes,
      concurrency,
      skipped: Array.isArray(payload.skipped) ? payload.skipped.filter((entry) => entry && typeof entry === "object") : [],
    };
  }

  async function run(payload = {}) {
    const request = parseRequest(payload);
    if (!request.ok) return request;
    if (request.hostIds.length === 0 && request.skipped.length === 0) {
      return { ok: false, code: "NO_TARGETS", error: "No hosts to run on." };
    }
    const controller = new AbortController();
    activeControllers.set(controller, typeof payload.owner === "string" ? payload.owner : "");
    const semaphore = createSemaphore(request.concurrency);
    try {
      const results = await Promise.all(request.hostIds.map(async (hostId) => {
        let release = null;
        try {
          release = await semaphore.acquire(controller.signal);
        } catch {
          return { hostId, status: FLEET_STATUS.CANCELLED, error: "Cancelled." };
        }
        try {
          return { hostId, ...(await runOnHost(hostId, request, controller.signal)) };
        } finally {
          release();
        }
      }));
      const labels = new Map((Array.isArray(payload.hostMeta) ? payload.hostMeta : [])
        .filter((meta) => meta && typeof meta.hostId === "string")
        .map((meta) => [meta.hostId, meta]));
      const entries = [
        ...results.map((result) => ({
          ...result,
          label: str(labels.get(result.hostId)?.label),
          hostname: str(labels.get(result.hostId)?.hostname),
        })),
        ...request.skipped.map((entry) => ({
          hostId: str(entry.hostId),
          label: str(entry.label),
          hostname: str(entry.hostname),
          status: str(entry.status) || FLEET_STATUS.UNSUPPORTED,
          error: str(entry.error) || "Skipped.",
        })),
      ];
      const recordedHostKeys = service.drainHostKeyRecords();
      return {
        ok: true,
        action: request.action,
        path: request.path,
        ...groupFileResults(request.action, entries),
        ...(recordedHostKeys.length > 0 ? { recordedHostKeys } : {}),
      };
    } finally {
      activeControllers.delete(controller);
    }
  }

  function cancelAll(reason = "Fleet file operations were cancelled.", filter = {}) {
    let count = 0;
    for (const [controller, owner] of activeControllers) {
      if (typeof filter.owner === "string" && owner !== filter.owner) continue;
      if (typeof filter.notOwner === "string" && owner === filter.notOwner) continue;
      controller.abort(new Error(reason));
      count += 1;
    }
    return { ok: true, cancelledRequests: count };
  }

  return { run, cancelAll };
}

module.exports = {
  FILE_ACTIONS,
  FILE_LIMITS,
  createFleetFiles,
  groupFileResults,
};
