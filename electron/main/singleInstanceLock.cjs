"use strict";

/**
 * Single-instance lock with recovery on macOS and Linux.
 *
 * `app.requestSingleInstanceLock()` returns false both when a running instance
 * received this launch and when Chromium could not create the lock at all.
 * Quitting on the second one looks like an ordinary second launch: exit code 0
 * after about 100 ms, with no window and no message.
 *
 * What Electron 45.5.0 does (read in its source, confirmed with its Linux binary):
 * - It fails that way when userData or the temp directory rejects new files
 *   (permissions, read-only or full disk), or when something other than a
 *   symlink blocks a lock path.
 * - It does not fail on a stale lock alone. It takes over a lock whose PID is
 *   dead or reused, whose hostname differs, or whose socket is gone. Those cases
 *   are handled here too, because nothing documents that an update keeps it so.
 * - It may remove SingletonLock before returning false, even the lock of an
 *   instance that is running. A missing or odd lock therefore never proves that
 *   nobody owns the profile; the socket has to be checked as well.
 */

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { getSystemErrorName } = require("node:util");
const { Worker } = require("node:worker_threads");

const DIAGNOSTIC_SOURCE = "single-instance-lock";
const SINGLETON_FILES = ["SingletonLock", "SingletonSocket", "SingletonCookie"];
const MAX_PID = 0x7fffffff;
// An instance that is starting up creates its lock just before its socket.
const STARTUP_GRACE_MS = 250;
const PROCESS_QUERY_TIMEOUT_MS = 1000;
const SOCKET_PROBE_TIMEOUT_MS = 1000;

const OUTCOME_MESSAGES = {
  recovered: "Got the single-instance lock on the second attempt",
  "handed-off": "Another instance finished starting after the first lock attempt failed",
  failed: "Could not get the single-instance lock and found no running instance",
};

/** Parse Chromium's "<hostname>-<pid>". Hostnames can contain "-" themselves. */
function parseLockTarget(target) {
  const match = /^(.+)-(\d+)$/.exec(target ?? "");
  const pid = Number(match?.[2]);
  // PID 0 has to be rejected: kill(0, 0) succeeds for our own process group.
  if (!(pid > 0 && pid <= MAX_PID)) return null;
  return { hostname: match[1], pid };
}

/** macOS can report one machine as "Dmac", "dmac.local" or "Dmac.local.". */
function isSameHost(left, right) {
  const normalize = (name) => String(name).toLowerCase().replace(/\.$/, "").replace(/\.local$/, "");
  return normalize(left) === normalize(right);
}

/** "ENOSPC: no space left on device", without the path that Node appends. */
function describeError(error) {
  return String(error?.message || error).split(",")[0];
}

function readEntry(fsModule, filePath) {
  try {
    const stat = fsModule.lstatSync(filePath);
    if (stat.isSymbolicLink()) return { type: "symlink", target: fsModule.readlinkSync(filePath) };
    if (stat.isSocket()) return { type: "socket" };
    return { type: stat.isDirectory() ? "directory" : "file" };
  } catch (error) {
    return { type: error?.code === "ENOENT" ? "missing" : `unreadable (${error?.code})` };
  }
}

/**
 * Executable name of a process: "" when nothing runs under this PID any more,
 * null when the system does not say.
 *
 * Uses `comm=` and not `args=`, because the arguments of another launch can
 * contain a password. On macOS `comm=` is the executable path, which ps cuts off
 * at 79 columns without `-ww`.
 */
function readExecutableName(pid, {
  platform = process.platform,
  fsModule = fs,
  execFile = execFileSync,
} = {}) {
  if (platform === "linux") {
    try {
      // The kernel appends " (deleted)" after an update replaced the binary.
      return path.basename(fsModule.readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, ""));
    } catch (error) {
      return error?.code === "ENOENT" ? "" : null;
    }
  }
  try {
    const command = execFile("/bin/ps", ["-ww", "-p", String(pid), "-o", "comm="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: PROCESS_QUERY_TIMEOUT_MS,
    }).trim();
    // ps prints "(name)" when it cannot read the command line of the process.
    return path.basename(command.replace(/^\((.*)\)$/, "$1"));
  } catch (error) {
    return error?.status === 1 ? "" : null;
  }
}

const SOCKET_PROBE_SOURCE = `
const { workerData: { signal, socketPath } } = require("node:worker_threads");
const socket = require("node:net").connect(socketPath);
const settle = (result) => {
  Atomics.store(signal, 0, result);
  Atomics.notify(signal, 0);
  socket.destroy();
};
socket.once("connect", () => settle(1));
socket.once("error", (error) => settle(error.errno));
`;

/**
 * Whether anything listens on a Unix socket: "listening", an error name, or
 * "timeout". Startup cannot continue without the answer and Node has no
 * synchronous connect, so a worker connects while this thread waits.
 */
function probeUnixSocket(socketPath, timeoutMs = SOCKET_PROBE_TIMEOUT_MS) {
  const signal = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(SOCKET_PROBE_SOURCE, {
    eval: true,
    execArgv: [],
    workerData: { signal, socketPath },
  });
  worker.on("error", () => {});
  Atomics.wait(signal, 0, 0, timeoutMs);
  void worker.terminate();
  const result = Atomics.load(signal, 0);
  if (result === 0) return "timeout";
  return result > 0 ? "listening" : getSystemErrorName(result);
}

function sleepSync(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function describeProcess(ctx, pid) {
  // Left by the attempt that just failed, or the same PID again after a reboot.
  if (pid === ctx.pid) return { state: "self" };
  try {
    ctx.signalProcess(pid, 0);
  } catch (error) {
    if (error?.code === "ESRCH") return { state: "dead" };
    // Alive, but another user's process cannot be our instance.
    if (error?.code === "EPERM") return { state: "other-user" };
    return { state: "unverified" };
  }
  const executable = ctx.readExecutableName(pid);
  if (executable === null) return { state: "unverified" };
  if (executable === "") return { state: "dead" };
  // Our own name covers packaged ("Netcatty") and unpackaged ("Electron") runs,
  // which never share a profile.
  const isNetcatty = executable.toLowerCase() === path.basename(ctx.execPath).toLowerCase();
  return { state: isNetcatty ? "netcatty" : "other-program", executable };
}

function readSocketState(ctx, entry) {
  if (entry.type === "missing") return "missing";
  const socketPath = path.resolve(ctx.userDataDir, entry.target ?? "SingletonSocket");
  if (readEntry(ctx.fsModule, socketPath).type === "missing") return "target-missing";
  return ctx.probeSocket(socketPath);
}

/**
 * Find out who owns the profile.
 * - "live": the lock names a running Netcatty, or something answers on the
 *   socket. The files must stay.
 * - "unverified": some process might own it. The files stay as well, but a
 *   failure is still reported.
 * - "none": whatever is left can be removed.
 *
 * A different hostname does not change this. It is usually this Mac under an
 * earlier name, so the PID is checked either way, and Electron itself takes over
 * locks from other hosts without asking.
 */
function inspectLock(ctx) {
  const entries = {};
  for (const name of SINGLETON_FILES) {
    entries[name] = readEntry(ctx.fsModule, path.join(ctx.userDataDir, name));
  }
  const holder = parseLockTarget(entries.SingletonLock.target);
  const holderProcess = holder ? describeProcess(ctx, holder.pid) : { state: "unknown" };
  // The PID alone settles an ordinary second launch, without starting a worker.
  const socketState = holderProcess.state === "netcatty"
    ? "not-checked"
    : readSocketState(ctx, entries.SingletonSocket);

  let owner = "none";
  // EAGAIN means that the queue of the listener is full.
  if (holderProcess.state === "netcatty" || ["listening", "EAGAIN"].includes(socketState)) {
    owner = "live";
  } else if (holderProcess.state === "unverified" || socketState === "timeout") {
    owner = "unverified";
  }

  return {
    owner,
    entries,
    report: {
      owner,
      lock: {
        ...entries.SingletonLock,
        ...(holder && { pid: holder.pid, hostnameMatches: isSameHost(holder.hostname, ctx.hostname) }),
        process: holderProcess,
      },
      socket: { ...entries.SingletonSocket, state: socketState },
      // The value authenticates the socket directory, so only its type is kept.
      cookie: { type: entries.SingletonCookie.type },
    },
  };
}

/** Remove the entries themselves, never their targets, and only if still unchanged. */
function removeStaleFiles(ctx, entries) {
  const removal = {};
  for (const name of SINGLETON_FILES) {
    const inspected = entries[name];
    if (inspected.type === "missing") continue;
    const filePath = path.join(ctx.userDataDir, name);
    const current = readEntry(ctx.fsModule, filePath);
    if (current.type !== inspected.type || current.target !== inspected.target) {
      removal[name] = "changed, kept";
      continue;
    }
    try {
      ctx.fsModule.unlinkSync(filePath);
      removal[name] = "removed";
    } catch (error) {
      // Another launch can clean up at the same time.
      removal[name] = error?.code === "ENOENT" ? "already gone" : describeError(error);
    }
  }
  return removal;
}

/**
 * Chromium prints the step that failed to stderr only, where nobody sees it for
 * a Dock launch. Repeat its file operations to learn the reason.
 */
function probeDirectories(ctx) {
  const attempt = (operation) => {
    try {
      operation();
      return "ok";
    } catch (error) {
      return describeError(error);
    }
  };
  // This has to be the directory Chromium uses, so tempDirBridge does not apply.
  const tempDir = ctx.app.getPath("temp");
  return {
    userDataDir: ctx.userDataDir,
    userData: attempt(() => {
      const probePath = path.join(ctx.userDataDir, `.netcatty-lock-probe-${ctx.pid}`);
      ctx.fsModule.symlinkSync("probe", probePath);
      ctx.fsModule.unlinkSync(probePath);
    }),
    tempDir,
    temp: attempt(() => {
      ctx.fsModule.rmdirSync(ctx.fsModule.mkdtempSync(path.join(tempDir, "netcatty-lock-probe-")));
    }),
  };
}

function describeFailure({ userDataDir, tempDir, userData, temp }) {
  const paragraphs = [
    "Netcatty could not create the lock that keeps two copies from using the same data, and found no running copy.",
  ];
  if (userData === "ok" && temp === "ok") {
    paragraphs.push(
      `The lock files in the data folder could not be replaced:\n${userDataDir}`,
      "Wait a minute and open Netcatty again. If that does not help, restart your computer, "
        + "then delete the files whose names start with \"Singleton\" from that folder.",
    );
  } else {
    paragraphs.push(
      userData === "ok"
        ? `The temporary folder cannot be written to (${temp}):\n${tempDir}`
        : `The data folder cannot be written to (${userData}):\n${userDataDir}`,
      "Check the free disk space and the permissions of that folder, then open Netcatty again.",
    );
  }
  // The crash logs are in the data folder, so there is no entry if that is the problem.
  if (userData === "ok") paragraphs.push(`Details: ${path.join(userDataDir, "crash-logs")}`);
  return { title: "Netcatty could not start", message: paragraphs.join("\n\n") };
}

function recoverLock(ctx) {
  const first = inspectLock(ctx);
  // An ordinary second launch. It is not recorded, because command-line and
  // deep-link launches do this all day and every entry counts as a crash log.
  if (first.owner === "live") return { gotLock: false, failure: null };

  const directories = probeDirectories(ctx);
  ctx.sleep(STARTUP_GRACE_MS);
  const settled = inspectLock(ctx);
  const removal = settled.owner === "none" ? removeStaleFiles(ctx, settled.entries) : {};
  // Also right if an owner has appeared by now: it was not listening before, so
  // it has not received this launch.
  const gotLock = ctx.requestLock();
  const last = gotLock ? null : inspectLock(ctx);

  let outcome = "failed";
  if (gotLock) outcome = "recovered";
  else if (last.owner === "live") outcome = "handed-off";
  ctx.captureDiagnostic(DIAGNOSTIC_SOURCE, OUTCOME_MESSAGES[outcome], {
    outcome,
    appVersion: ctx.app.getVersion?.(),
    hostname: ctx.hostname,
    directories,
    inspections: [first, settled, last].filter(Boolean).map(({ report }) => report),
    removal,
  });
  return { gotLock, failure: outcome === "failed" ? describeFailure(directories) : null };
}

/**
 * Request the single-instance lock. If that fails and no running instance owns
 * it, clear stale lock files and try once more.
 *
 * The caller has to quit when `gotLock` is false. `failure` is then the text for
 * an error box, or null if a running instance owns the lock (on Windows that is
 * assumed). The caller shows it, because it has to drop the launch arguments
 * before a modal box opens.
 *
 * @param {object} options Tests can also replace any default that is set below.
 * @param {object} options.app Electron's app.
 * @param {() => boolean} options.requestLock Requests the lock with the launch arguments attached.
 * @param {(source: string, message: string, extra: object) => void} options.captureDiagnostic
 * @returns {{ gotLock: boolean, failure: { title: string, message: string } | null }}
 */
function acquireSingleInstanceLock({ platform = process.platform, ...options }) {
  if (options.requestLock()) return { gotLock: true, failure: null };
  // Windows uses a hidden window instead of lock files.
  if (platform === "win32") return { gotLock: false, failure: null };

  const userDataDir = options.app.getPath("userData");
  try {
    return recoverLock({
      pid: process.pid,
      execPath: process.execPath,
      hostname: os.hostname(),
      fsModule: fs,
      signalProcess: process.kill,
      readExecutableName,
      probeSocket: probeUnixSocket,
      sleep: sleepSync,
      ...options,
      userDataDir,
    });
  } catch (error) {
    // A fault in here must not bring back the silent exit.
    options.captureDiagnostic(DIAGNOSTIC_SOURCE, "Lock recovery failed", {
      outcome: "failed",
      error: String(error?.stack || error),
    });
    return { gotLock: false, failure: describeFailure({ userDataDir, userData: "ok", temp: "ok" }) };
  }
}

module.exports = {
  acquireSingleInstanceLock,
  isSameHost,
  parseLockTarget,
  probeUnixSocket,
  readExecutableName,
};
