"use strict";

/**
 * Fleet service (terminal worker, or main when the worker is disabled).
 *
 * Holds in-memory credential plans pushed by the renderer, dials headless SSH
 * transports with the Monitor pattern, runs commands concurrently over pooled
 * transports and keeps a bounded job store for long-running work.
 *
 * Secrets live only inside plan closures and never appear in any return value.
 */

const crypto = require("node:crypto");
const { StringDecoder } = require("node:string_decoder");
const {
  FLEET_STATUS,
  classifyDialError,
  groupFleetResults,
  isFinalStatus,
  normalizeTailLines,
} = require("./fleetResults.cjs");
const {
  buildSudoCommand,
  createSudoSentinel,
  createSudoStateMachine,
  scrubSecret,
} = require("./fleetSudo.cjs");

const FLEET_LIMITS = Object.freeze({
  planTtlMs: 15 * 60_000,
  dialConcurrency: 16,
  defaultConcurrency: 16,
  maxConcurrency: 64,
  globalConcurrency: 64,
  channelsPerTransport: 4,
  defaultWaitSec: 40,
  maxWaitSec: 100,
  defaultTimeoutSec: 600,
  maxTimeoutSec: 3600,
  maxActiveJobs: 32,
  jobRetentionMs: 30 * 60_000,
  ringBufferChars: 1024 * 1024,
  maxRetainedChars: 64 * 1024 * 1024,
  maxHostsPerRequest: 500,
  maxCommandChars: 64 * 1024,
  maxStdinChars: 1024 * 1024,
  openingTimeoutMs: 20_000,
  sudoAuthTimeoutMs: 20_000,
  stopSettleMs: 5_000,
  exitCloseGraceMs: 3_000,
  sweepIntervalMs: 60_000,
});

const PLAN_MISSING_MESSAGE = "No connection plan is loaded for this host (it expired or the vault changed). Retry the request.";

function str(value) {
  return typeof value === "string" ? value : "";
}

function clampNumber(value, min, max, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function uniqueStrings(list, max = Infinity) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const entry of list) {
    if (typeof entry !== "string") continue;
    const value = entry.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
    if (out.length >= max) break;
  }
  return out;
}

function createAbortError(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const error = new Error(typeof reason === "string" && reason ? reason : "The operation was cancelled.");
  error.name = "AbortError";
  return error;
}

function createFleetError(status, message, code) {
  const error = new Error(message || status);
  error.fleetStatus = status;
  if (code) error.code = code;
  return error;
}

function once(fn) {
  let called = false;
  return () => {
    if (called) return;
    called = true;
    fn();
  };
}

/** FIFO counting semaphore with abortable waits. */
function createSemaphore(limit) {
  const max = Math.max(1, Math.floor(Number(limit) || 1));
  let active = 0;
  const waiters = [];

  function release() {
    active = Math.max(0, active - 1);
    pump();
  }

  function pump() {
    while (active < max && waiters.length > 0) {
      const waiter = waiters.shift();
      if (waiter.settled) continue;
      waiter.settled = true;
      waiter.cleanup();
      active += 1;
      waiter.resolve(once(release));
    }
  }

  function acquire(signal) {
    if (signal?.aborted) return Promise.reject(createAbortError(signal));
    if (active < max && waiters.length === 0) {
      active += 1;
      return Promise.resolve(once(release));
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve,
        settled: false,
        cleanup: () => signal?.removeEventListener?.("abort", onAbort),
      };
      function onAbort() {
        if (waiter.settled) return;
        waiter.settled = true;
        waiter.cleanup();
        const index = waiters.indexOf(waiter);
        if (index >= 0) waiters.splice(index, 1);
        reject(createAbortError(signal));
      }
      signal?.addEventListener?.("abort", onAbort, { once: true });
      waiters.push(waiter);
    });
  }

  return {
    acquire,
    get active() {
      return active;
    },
    get pending() {
      return waiters.length;
    },
    get limit() {
      return max;
    },
  };
}

/** Keeps the last `maxChars` characters of a stream. */
function createOutputBuffer(maxChars) {
  const limit = Math.max(1, Math.floor(maxChars));
  let text = "";
  let dropped = 0;
  function compact() {
    if (text.length > limit) {
      dropped += text.length - limit;
      text = text.slice(text.length - limit);
    }
  }
  return {
    append(chunk) {
      if (!chunk) return;
      text += chunk;
      if (text.length > limit * 1.25) compact();
    },
    read() {
      compact();
      return text;
    },
    get truncated() {
      return dropped > 0 || text.length > limit;
    },
    get length() {
      return Math.min(text.length, limit);
    },
  };
}

async function defaultIsUnsupportedTransport(transport) {
  const remoteVersion = transport?.conn?._remoteVer;
  if (typeof remoteVersion !== "string" || !remoteVersion) return false;
  try {
    const { remoteSoftwareRequiresSingleChannel } = require("../../../domain/singleChannelSshBanner.shared.cjs");
    if (remoteSoftwareRequiresSingleChannel(remoteVersion)) return true;
  } catch {
    // Missing helper: treat as supported.
  }
  try {
    const { detectVendorFromSshVersion } = await import("../../../domain/sshServerVendor.mjs");
    return Boolean(detectVendorFromSshVersion(remoteVersion));
  } catch {
    return false;
  }
}

/**
 * @param {object} deps
 * @param {(event: { sender: object }, options: object) => Promise<{ transport?: object }>} deps.startConnection
 * @param {(sessionId: string) => unknown} [deps.cancelConnection]
 * @param {object} deps.pool sshConnectionPool-compatible module
 * @param {(options: object) => object|Promise<object>} [deps.prepareOptions]
 * @param {Function} deps.openExecStream openBoundedSshExecStream-compatible opener
 * @param {Function} deps.terminateStream terminateSshExecStream-compatible killer
 */
function createFleetService(deps = {}) {
  const {
    startConnection,
    cancelConnection,
    pool,
    prepareOptions = (options) => options,
    hostKeyVerifier = null,
    keyboardInteractiveHandler = null,
    passphraseHandler = null,
    fidoPromptHandler = null,
    openExecStream,
    terminateStream,
    isUnsupportedTransport = defaultIsUnsupportedTransport,
    now = Date.now,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval,
    defer = (fn) => setImmediate(fn),
    randomUUID = () => crypto.randomUUID(),
    randomBytes = crypto.randomBytes,
  } = deps;
  const limits = { ...FLEET_LIMITS, ...(deps.limits || {}) };

  const plans = new Map();
  const tofuKeys = new Map();
  const pendingHostKeyRecords = [];
  const jobs = new Map();
  const dialSemaphore = createSemaphore(limits.dialConcurrency);
  const globalSemaphore = createSemaphore(limits.globalConcurrency);
  const channelSemaphores = new WeakMap();
  let syntheticSenderSeq = 0;
  let sweepTimer = null;
  let disposed = false;

  function ensureSweepTimer() {
    if (sweepTimer || disposed || !limits.sweepIntervalMs) return;
    sweepTimer = setIntervalFn(sweep, limits.sweepIntervalMs);
    sweepTimer?.unref?.();
  }

  // ── Plans ──────────────────────────────────────────────────────────

  function prepare(payload = {}) {
    ensureSweepTimer();
    sweep();
    const list = Array.isArray(payload?.plans) ? payload.plans : [];
    let prepared = 0;
    const rejected = [];
    for (const raw of list.slice(0, limits.maxHostsPerRequest * 4)) {
      const hostId = str(raw?.hostId).trim();
      const options = raw?.options && typeof raw.options === "object" ? raw.options : null;
      if (!hostId || !options || !str(options.hostname)) {
        rejected.push({ hostId, error: "Invalid connection plan (missing host or hostname)." });
        continue;
      }
      const ownOptions = { ...options };
      // Plans are per host and shared by every caller. A plan pushed without sudo
      // (fleet_files, a plain fleet_exec) must not strip the sudo password from a
      // sudo job's runs still queued on this host; a sudo request always carries
      // the key (empty when nothing is saved) and replaces it.
      const sudoPassword = Object.prototype.hasOwnProperty.call(raw, "sudoPassword")
        ? str(raw.sudoPassword) || null
        : inheritedSudoPassword(hostId, ownOptions);
      const secrets = [ownOptions.password, sudoPassword]
        .filter((secret) => typeof secret === "string" && secret.length >= 4);
      plans.set(hostId, {
        hostId,
        label: str(raw.label),
        hostname: ownOptions.hostname,
        expiresAt: now() + limits.planTtlMs,
        getOptions: () => ownOptions,
        getSudoPassword: () => sudoPassword,
        scrub: (text) => secrets.reduce((value, secret) => scrubSecret(value, secret), str(text)),
      });
      prepared += 1;
    }
    return { ok: true, prepared, rejected };
  }

  /** The sudo password of the live plan for the same login on this host, if any. */
  function inheritedSudoPassword(hostId, options) {
    const previous = plans.get(hostId);
    if (!previous || previous.expiresAt <= now()) return null;
    const before = previous.getOptions();
    const sameLogin = str(before.hostname) === str(options.hostname)
      && (Number(before.port) || 22) === (Number(options.port) || 22)
      && str(before.username) === str(options.username);
    return sameLogin ? previous.getSudoPassword() : null;
  }

  function getPlan(hostId) {
    const plan = plans.get(hostId);
    if (!plan) return null;
    if (plan.expiresAt <= now()) {
      plans.delete(hostId);
      return null;
    }
    plan.expiresAt = now() + limits.planTtlMs;
    return plan;
  }

  function invalidate(reason = "invalidated") {
    const cleared = plans.size;
    plans.clear();
    return { ok: true, cleared, reason };
  }

  // ── Headless dialing ───────────────────────────────────────────────

  function tofuKey(hostname, port) {
    return `${str(hostname).toLowerCase()}:${Number(port) || 22}`;
  }

  function handleDialPrompt(sender, context, channel, payload) {
    const requestId = payload?.requestId;
    const event = { sender };
    const respond = (handler, response) => {
      if (!handler || typeof handler.handleResponse !== "function" || !requestId) return;
      defer(() => {
        try {
          handler.handleResponse(event, { requestId, ...response });
        } catch {
          // A request may already be settled by a timeout or cancel.
        }
      });
    };
    switch (channel) {
      case "netcatty:host-key:verify": {
        let accept = false;
        if (payload?.status === "unknown") {
          const key = tofuKey(payload.hostname, payload.port);
          const known = tofuKeys.get(key) || new Map();
          const previous = known.get(payload.keyType);
          if (previous && previous !== payload.fingerprint) {
            context.hostKeyChanged = true;
          } else {
            accept = true;
            if (!previous) {
              known.set(payload.keyType, payload.fingerprint);
              tofuKeys.set(key, known);
              const record = {
                hostname: str(payload.hostname),
                port: Number(payload.port) || 22,
                keyType: str(payload.keyType),
                fingerprint: str(payload.fingerprint),
                ...(payload.publicKey ? { publicKey: str(payload.publicKey) } : {}),
              };
              pendingHostKeyRecords.push(record);
              if (pendingHostKeyRecords.length > 500) pendingHostKeyRecords.shift();
            }
          }
        } else {
          // "changed" (or anything we do not understand) is never accepted.
          context.hostKeyChanged = true;
        }
        respond(hostKeyVerifier, { accept, addToKnownHosts: false });
        return;
      }
      case "netcatty:keyboard-interactive":
        context.interactiveRequired = true;
        respond(keyboardInteractiveHandler, { cancelled: true, responses: [] });
        return;
      case "netcatty:passphrase-request":
        context.interactiveRequired = true;
        respond(passphraseHandler, { cancelled: true });
        return;
      case "netcatty:fido-prompt-request":
        context.interactiveRequired = true;
        respond(fidoPromptHandler, { cancelled: true });
        return;
      default:
        // Progress, test results and exit notices have no listener here.
        return;
    }
  }

  function createDialSender(context) {
    syntheticSenderSeq += 1;
    const sender = {
      // Negative ids never collide with real webContents ids.
      id: -(1_000_000_000 + syntheticSenderSeq),
      isDestroyed: () => false,
      send(channel, payload) {
        try {
          handleDialPrompt(sender, context, channel, payload);
        } catch {
          // Never let a prompt shim break the SSH state machine.
        }
      },
    };
    return sender;
  }

  async function acquireTransport(plan, signal) {
    if (signal?.aborted) throw createFleetError(FLEET_STATUS.CANCELLED, "Cancelled before connecting.");
    let options = plan.getOptions();
    try {
      options = (await prepareOptions(options)) || options;
    } catch {
      // Agent forwarding preparation is best-effort.
    }
    const endpoint = pool.buildConnectionReuseEndpoint(options);
    const reusable = pool.findTransportByEndpoint(endpoint);
    if (reusable) return reusable;

    let releaseDial;
    try {
      releaseDial = await dialSemaphore.acquire(signal);
    } catch {
      throw createFleetError(FLEET_STATUS.CANCELLED, "Cancelled before connecting.");
    }
    const context = { hostKeyChanged: false, interactiveRequired: false };
    const sessionId = `fleet-${randomUUID()}`;
    const passphraseController = new AbortController();
    const onAbort = () => {
      passphraseController.abort();
      try {
        cancelConnection?.(sessionId);
      } catch {
        // Cancellation is best-effort.
      }
    };
    let coordination = null;
    try {
      coordination = pool.beginTransportDial(endpoint, { kind: "channel" });
      if (coordination.role === "reuse") return coordination.transport;
      if (coordination.role === "join") return await pool.waitForTransportDial(coordination, { signal });
      signal?.addEventListener?.("abort", onAbort, { once: true });
      const result = await startConnection({ sender: createDialSender(context) }, {
        ...options,
        sessionId,
        reuseTransport: false,
        _monitorMode: true,
        sshDebugLogEnabled: false,
        _passphraseSignal: passphraseController.signal,
      });
      const transport = result?.transport;
      if (!transport) throw new Error("Fleet authentication did not produce a transport");
      pool.completeTransportDial(coordination, transport);
      return transport;
    } catch (error) {
      if (coordination?.role === "leader") pool.failTransportDial(coordination, error);
      if (error?.fleetStatus) throw error;
      const classified = classifyDialError(error, { ...context, cancelled: Boolean(signal?.aborted) });
      throw createFleetError(classified.status, classified.error);
    } finally {
      signal?.removeEventListener?.("abort", onAbort);
      releaseDial();
    }
  }

  function channelSemaphoreFor(transport) {
    let semaphore = channelSemaphores.get(transport);
    if (!semaphore) {
      semaphore = createSemaphore(limits.channelsPerTransport);
      channelSemaphores.set(transport, semaphore);
    }
    return semaphore;
  }

  const execLeaseKind = () => pool.LEASE_KINDS?.exec || "exec";

  /**
   * Dial (or reuse) the host transport, hold an exec lease and one channel slot,
   * then run `fn`. Used by exec runs and fleet file operations.
   */
  async function withHostTransport(hostId, signal, fn) {
    const plan = getPlan(hostId);
    if (!plan) throw createFleetError(FLEET_STATUS.ERROR, PLAN_MISSING_MESSAGE, "PLAN_MISSING");
    let transport = await acquireTransport(plan, signal);
    if (await isUnsupportedTransport(transport)) {
      throw createFleetError(
        FLEET_STATUS.UNSUPPORTED,
        "This SSH server allows only one channel or is a network device; fleet tools need a POSIX exec channel. Use a Netcatty terminal tab instead.",
      );
    }
    const holder = {};
    try {
      pool.borrowTransport(transport, { kind: execLeaseKind(), holder });
    } catch {
      // The pooled transport closed between lookup and borrow: dial once more.
      transport = await acquireTransport(plan, signal);
      try {
        pool.borrowTransport(transport, { kind: execLeaseKind(), holder });
      } catch (error) {
        throw createFleetError(FLEET_STATUS.UNREACHABLE, error?.message || "SSH transport closed.");
      }
    }
    let releaseChannel = null;
    try {
      try {
        releaseChannel = await channelSemaphoreFor(transport).acquire(signal);
      } catch {
        throw createFleetError(FLEET_STATUS.CANCELLED, "Cancelled while waiting for a free SSH channel.");
      }
      return await fn({ transport, plan });
    } finally {
      releaseChannel?.();
      try {
        pool.returnTransport(holder);
      } catch {
        // Already released by a pool reset.
      }
    }
  }

  // ── Exec runs ──────────────────────────────────────────────────────

  function createRun(hostId, meta = {}) {
    return {
      hostId,
      label: str(meta.label),
      hostname: str(meta.hostname),
      status: "queued",
      exitCode: null,
      error: "",
      stdout: createOutputBuffer(limits.ringBufferChars),
      stderr: createOutputBuffer(limits.ringBufferChars),
      startedAt: null,
      finishedAt: null,
      scrub: (text) => str(text),
    };
  }

  function finalizeRun(run, outcome) {
    if (isFinalStatus(run.status)) return;
    run.status = outcome.status || FLEET_STATUS.ERROR;
    run.exitCode = Number.isInteger(outcome.exitCode) ? outcome.exitCode : null;
    run.error = outcome.error ? run.scrub(String(outcome.error)) : "";
    run.finishedAt = now();
  }

  function runCommandOnTransport(job, run, transport, sudoPassword) {
    return new Promise((resolve) => {
      const sentinel = job.sudo ? createSudoSentinel(randomBytes) : null;
      const remoteCommand = job.sudo ? buildSudoCommand(job.command, sentinel) : job.command;
      const stdoutDecoder = new StringDecoder("utf8");
      const stderrDecoder = new StringDecoder("utf8");
      let stream = null;
      let settled = false;
      let exitCode = null;
      let exitSignal = null;
      let runTimer = null;
      let sudoTimer = null;
      let graceTimer = null;
      let sudoMachine = null;
      run.status = "running";
      run.startedAt = now();

      const clearTimers = () => {
        for (const timer of [runTimer, sudoTimer, graceTimer]) {
          if (timer) clearTimeoutFn(timer);
        }
        runTimer = null;
        sudoTimer = null;
        graceTimer = null;
      };
      const kill = () => {
        if (!stream) return;
        try {
          terminateStream(stream);
        } catch {
          // Already closed.
        }
      };
      const settle = (outcome) => {
        if (settled) return;
        settled = true;
        clearTimers();
        job.signal.removeEventListener("abort", onAbort);
        finalizeRun(run, outcome);
        resolve();
      };
      // Settle before killing: a channel that closes synchronously on kill must not
      // turn a cancel or timeout into a generic "terminated by signal" error.
      function onAbort() {
        settle({ status: FLEET_STATUS.CANCELLED, error: "Cancelled while running." });
        kill();
      }
      const appendStderr = (text) => {
        if (!text) return;
        if (sudoMachine) {
          const visible = sudoMachine.processStderr(text);
          if (visible) run.stderr.append(visible);
        } else {
          run.stderr.append(text);
        }
      };
      const finish = () => {
        if (settled) return;
        run.stdout.append(stdoutDecoder.end());
        appendStderr(stderrDecoder.end());
        if (sudoMachine) {
          const failure = sudoMachine.finish(exitCode);
          if (failure) {
            settle({ status: failure.status, error: failure.message });
            return;
          }
        }
        if (exitCode === 0) settle({ status: FLEET_STATUS.OK, exitCode: 0 });
        else if (Number.isInteger(exitCode)) settle({ status: FLEET_STATUS.NONZERO, exitCode });
        else {
          settle({
            status: FLEET_STATUS.ERROR,
            error: exitSignal
              ? `The command was terminated by signal ${exitSignal}.`
              : "The command ended without an exit status.",
          });
        }
      };

      Promise.resolve()
        .then(() => openExecStream(transport.conn, remoteCommand, {}, { openingTimeoutMs: limits.openingTimeoutMs }))
        .then((opened) => {
          if (settled || job.signal.aborted) {
            try {
              terminateStream(opened);
            } catch {
              // ignore
            }
            settle({ status: FLEET_STATUS.CANCELLED, error: "Cancelled before the command started." });
            return;
          }
          stream = opened;
          job.signal.addEventListener("abort", onAbort, { once: true });
          stream.on("data", (chunk) => run.stdout.append(stdoutDecoder.write(chunk)));
          stream.stderr?.on?.("data", (chunk) => appendStderr(stderrDecoder.write(chunk)));
          stream.on("exit", (code, signalName) => {
            if (Number.isInteger(code)) exitCode = code;
            if (signalName) exitSignal = signalName;
            if (!graceTimer) graceTimer = setTimeoutFn(finish, limits.exitCloseGraceMs);
          });
          stream.on("close", (code, signalName) => {
            if (exitCode === null && Number.isInteger(code)) exitCode = code;
            if (!exitSignal && typeof signalName === "string") exitSignal = signalName;
            finish();
          });
          stream.on("error", (error) => {
            settle({ status: FLEET_STATUS.ERROR, error: error?.message || "SSH channel error." });
            kill();
          });
          runTimer = setTimeoutFn(() => {
            settle({ status: FLEET_STATUS.TIMEOUT, error: `Timed out after ${job.timeoutSec}s.` });
            kill();
          }, job.timeoutSec * 1000);
          if (job.sudo) {
            sudoMachine = createSudoStateMachine({
              sentinel,
              password: sudoPassword,
              pendingStdin: job.stdin,
              writeStdin: (data) => stream.write(data),
              endStdin: () => stream.end(),
              kill,
            });
            sudoTimer = setTimeoutFn(() => {
              if (sudoMachine.state === "awaiting") sudoMachine.timeout();
            }, limits.sudoAuthTimeoutMs);
          } else {
            if (job.stdin) stream.write(job.stdin);
            stream.end();
          }
        })
        .catch((error) => {
          settle({
            status: job.signal.aborted ? FLEET_STATUS.CANCELLED : FLEET_STATUS.ERROR,
            error: error?.message || "Failed to open an SSH exec channel.",
          });
        });
    });
  }

  async function runHost(job, run) {
    if (job.signal.aborted) {
      finalizeRun(run, { status: FLEET_STATUS.CANCELLED, error: "Cancelled before start." });
      return;
    }
    run.status = "connecting";
    const knownPlan = plans.get(run.hostId);
    if (knownPlan) run.scrub = knownPlan.scrub;
    try {
      await withHostTransport(run.hostId, job.signal, async ({ transport, plan }) => {
        run.scrub = plan.scrub;
        await runCommandOnTransport(job, run, transport, plan.getSudoPassword());
      });
    } catch (error) {
      finalizeRun(run, {
        status: job.signal.aborted ? FLEET_STATUS.CANCELLED : (error?.fleetStatus || FLEET_STATUS.ERROR),
        error: error?.message || "Fleet execution failed.",
      });
    }
  }

  function parseExecPayload(payload = {}) {
    const command = str(payload.command);
    if (!command.trim()) return { ok: false, code: "INVALID_ARGUMENT", error: "command is required." };
    if (command.length > limits.maxCommandChars) {
      return { ok: false, code: "INVALID_ARGUMENT", error: `command is longer than ${limits.maxCommandChars} characters.` };
    }
    const hostIds = uniqueStrings(payload.hostIds);
    if (hostIds.length > limits.maxHostsPerRequest) {
      return { ok: false, code: "TOO_MANY_HOSTS", error: `At most ${limits.maxHostsPerRequest} hosts per request.` };
    }
    const skipped = (Array.isArray(payload.skipped) ? payload.skipped : [])
      .filter((entry) => entry && typeof entry === "object")
      .slice(0, limits.maxHostsPerRequest);
    if (hostIds.length === 0 && skipped.length === 0) {
      return { ok: false, code: "NO_TARGETS", error: "No hosts to run on." };
    }
    const stdin = typeof payload.stdin === "string" ? payload.stdin : null;
    if (stdin && stdin.length > limits.maxStdinChars) {
      return { ok: false, code: "INVALID_ARGUMENT", error: `stdin is larger than ${limits.maxStdinChars} characters.` };
    }
    return {
      ok: true,
      owner: str(payload.owner),
      command,
      hostIds,
      skipped,
      stdin,
      sudo: payload.sudo === true,
      waitSec: clampNumber(payload.waitSec, 0, limits.maxWaitSec, limits.defaultWaitSec),
      timeoutSec: Math.floor(clampNumber(payload.timeoutSec, 1, limits.maxTimeoutSec, limits.defaultTimeoutSec)),
      concurrency: Math.floor(clampNumber(payload.concurrency, 1, limits.maxConcurrency, limits.defaultConcurrency)),
      tailLines: normalizeTailLines(payload.tailLines),
      maxResponseChars: Number(payload.maxResponseChars) || undefined,
    };
  }

  function activeJobCount() {
    let count = 0;
    for (const job of jobs.values()) if (job.state === "running") count += 1;
    return count;
  }

  function startJob(parsed) {
    const controller = new AbortController();
    const job = {
      id: `fj-${randomUUID()}`,
      owner: parsed.owner,
      createdAt: now(),
      completedAt: null,
      state: "running",
      command: parsed.command,
      sudo: parsed.sudo,
      stdin: parsed.stdin,
      timeoutSec: parsed.timeoutSec,
      concurrency: parsed.concurrency,
      runs: new Map(),
      controller,
      signal: controller.signal,
      done: null,
    };
    const toRun = [];
    for (const hostId of parsed.hostIds) {
      const plan = plans.get(hostId);
      const run = createRun(hostId, { label: plan?.label, hostname: plan?.hostname });
      job.runs.set(hostId, run);
      if (!getPlan(hostId)) {
        finalizeRun(run, { status: FLEET_STATUS.ERROR, error: PLAN_MISSING_MESSAGE });
      } else {
        toRun.push(run);
      }
    }
    parsed.skipped.forEach((entry, index) => {
      const hostId = str(entry.hostId) || `skipped-${index}`;
      if (job.runs.has(hostId)) return;
      const run = createRun(hostId, entry);
      job.runs.set(hostId, run);
      finalizeRun(run, {
        status: Object.values(FLEET_STATUS).includes(entry.status) ? entry.status : FLEET_STATUS.UNSUPPORTED,
        error: str(entry.error) || "Skipped.",
      });
    });
    const jobSemaphore = createSemaphore(parsed.concurrency);
    job.done = Promise.all(toRun.map(async (run) => {
      let releaseJob = null;
      let releaseGlobal = null;
      try {
        releaseJob = await jobSemaphore.acquire(job.signal);
        releaseGlobal = await globalSemaphore.acquire(job.signal);
      } catch {
        releaseJob?.();
        finalizeRun(run, { status: FLEET_STATUS.CANCELLED, error: "Cancelled before start." });
        return;
      }
      try {
        await runHost(job, run);
      } catch (error) {
        finalizeRun(run, { status: FLEET_STATUS.ERROR, error: error?.message || "Fleet execution failed." });
      } finally {
        releaseGlobal();
        releaseJob();
      }
    })).then(() => {
      job.state = job.signal.aborted ? "cancelled" : "completed";
      job.completedAt = now();
    });
    jobs.set(job.id, job);
    return job;
  }

  function waitForJob(job, ms) {
    if (job.state !== "running" || !(ms > 0)) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeoutFn(resolve, ms);
      job.done.then(() => {
        clearTimeoutFn(timer);
        resolve();
      }, () => {
        clearTimeoutFn(timer);
        resolve();
      });
    });
  }

  function drainHostKeyRecords() {
    return pendingHostKeyRecords.splice(0, pendingHostKeyRecords.length);
  }

  function snapshotJob(job, options = {}) {
    const entries = [...job.runs.values()].map((run) => {
      const running = !isFinalStatus(run.status);
      return {
        hostId: run.hostId,
        label: run.label,
        hostname: run.hostname,
        status: running ? FLEET_STATUS.RUNNING : run.status,
        exitCode: run.exitCode,
        stdout: running ? "" : run.scrub(run.stdout.read()),
        stderr: running ? "" : run.scrub(run.stderr.read()),
        error: run.error,
        outputTruncated: !running && (run.stdout.truncated || run.stderr.truncated),
      };
    });
    const grouped = groupFleetResults(entries, {
      tailLines: options.tailLines,
      maxResponseChars: options.maxResponseChars,
    });
    const completed = job.state !== "running";
    const result = {
      ok: true,
      jobId: job.id,
      state: job.state,
      completed,
      elapsedMs: Math.max(0, (job.completedAt || now()) - job.createdAt),
      ...grouped,
    };
    if (!completed) {
      result.hint = "Hosts marked running are still working. Use fleet_job with action \"poll\" and this jobId (optionally waitSec) or action \"stop\".";
    }
    const recordedHostKeys = drainHostKeyRecords();
    if (recordedHostKeys.length > 0) result.recordedHostKeys = recordedHostKeys;
    return result;
  }

  function summarizeJob(job) {
    const counts = {};
    for (const run of job.runs.values()) {
      const status = isFinalStatus(run.status) ? run.status : FLEET_STATUS.RUNNING;
      counts[status] = (counts[status] || 0) + 1;
    }
    return {
      jobId: job.id,
      state: job.state,
      createdAt: new Date(job.createdAt).toISOString(),
      ...(job.completedAt ? { completedAt: new Date(job.completedAt).toISOString() } : {}),
      command: job.command.length > 160 ? `${job.command.slice(0, 157)}...` : job.command,
      sudo: job.sudo,
      hostCount: job.runs.size,
      counts,
    };
  }

  async function exec(payload = {}) {
    ensureSweepTimer();
    sweep();
    const parsed = parseExecPayload(payload);
    if (!parsed.ok) return parsed;
    if (activeJobCount() >= limits.maxActiveJobs) {
      return {
        ok: false,
        code: "TOO_MANY_JOBS",
        error: `At most ${limits.maxActiveJobs} fleet jobs may run at once. Stop or wait for a running job (fleet_job action "list").`,
      };
    }
    const job = startJob(parsed);
    await waitForJob(job, parsed.waitSec * 1000);
    return snapshotJob(job, parsed);
  }

  async function jobAction(payload = {}) {
    sweep();
    const action = str(payload.action) || "poll";
    // Jobs are private to the scope that started them (External MCP vs a chat).
    const visible = (candidate) => typeof payload.owner !== "string" || candidate.owner === payload.owner;
    if (action === "list") {
      return { ok: true, jobs: [...jobs.values()].filter(visible).map(summarizeJob) };
    }
    const job = jobs.get(str(payload.jobId));
    if (!job || !visible(job)) {
      return {
        ok: false,
        code: "JOB_NOT_FOUND",
        error: `Fleet job "${str(payload.jobId)}" was not found. Finished jobs are kept for ${Math.round(limits.jobRetentionMs / 60_000)} minutes.`,
      };
    }
    const snapshotOptions = {
      tailLines: normalizeTailLines(payload.tailLines),
      maxResponseChars: Number(payload.maxResponseChars) || undefined,
    };
    if (action === "stop") {
      if (job.state === "running") {
        job.controller.abort(new Error("Stopped by request."));
        await waitForJob(job, limits.stopSettleMs);
      }
      return snapshotJob(job, snapshotOptions);
    }
    if (action === "poll") {
      const waitSec = clampNumber(payload.waitSec, 0, limits.maxWaitSec, 0);
      await waitForJob(job, waitSec * 1000);
      return snapshotJob(job, snapshotOptions);
    }
    return { ok: false, code: "INVALID_ARGUMENT", error: "action must be poll, stop or list." };
  }

  function matchesOwnerFilter(owner, filter = {}) {
    if (typeof filter.owner === "string" && owner !== filter.owner) return false;
    if (typeof filter.notOwner === "string" && owner === filter.notOwner) return false;
    return true;
  }

  function cancelAll(reason = "Fleet operations were cancelled.", filter = {}) {
    let cancelledJobs = 0;
    for (const job of jobs.values()) {
      if (job.state !== "running" || !matchesOwnerFilter(job.owner, filter)) continue;
      job.controller.abort(new Error(reason));
      cancelledJobs += 1;
    }
    return { ok: true, cancelledJobs };
  }

  function sweep() {
    const current = now();
    for (const [hostId, plan] of plans) {
      if (plan.expiresAt <= current) plans.delete(hostId);
    }
    const finished = [];
    for (const [id, job] of jobs) {
      if (job.state === "running") continue;
      if (current - (job.completedAt || job.createdAt) > limits.jobRetentionMs) {
        jobs.delete(id);
      } else {
        finished.push(job);
      }
    }
    let retained = 0;
    for (const job of jobs.values()) {
      for (const run of job.runs.values()) retained += run.stdout.length + run.stderr.length;
    }
    finished.sort((a, b) => (a.completedAt || 0) - (b.completedAt || 0));
    while (retained > limits.maxRetainedChars && finished.length > 0) {
      const oldest = finished.shift();
      for (const run of oldest.runs.values()) retained -= run.stdout.length + run.stderr.length;
      jobs.delete(oldest.id);
    }
  }

  function stats() {
    return {
      ok: true,
      plans: plans.size,
      jobs: jobs.size,
      activeJobs: activeJobCount(),
      activeDials: dialSemaphore.active,
    };
  }

  function dispose() {
    disposed = true;
    if (sweepTimer) clearIntervalFn(sweepTimer);
    sweepTimer = null;
    cancelAll("Fleet service disposed.");
    invalidate("disposed");
  }

  return {
    prepare,
    invalidate,
    exec,
    job: jobAction,
    cancelAll,
    stats,
    dispose,
    withHostTransport,
    drainHostKeyRecords,
    matchesOwnerFilter,
    /** Test hooks. */
    _internals: {
      plans,
      jobs,
      tofuKeys,
      limits,
      dialSemaphore,
      globalSemaphore,
      sweep,
    },
  };
}

module.exports = {
  FLEET_LIMITS,
  PLAN_MISSING_MESSAGE,
  createFleetService,
  createOutputBuffer,
  createSemaphore,
  defaultIsUnsupportedTransport,
};
