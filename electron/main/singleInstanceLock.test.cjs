"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  acquireSingleInstanceLock,
  isSameHost,
  parseLockTarget,
  probeUnixSocket,
  readExecutableName,
} = require("./singleInstanceLock.cjs");

// Windows has no lock files, and creating symlinks there needs extra rights.
const posixTest = process.platform === "win32" ? test.skip : test;

const OWN_PID = 4242;
const HOLDER_PID = 5151;
const SOCKET_CONTENT = "left by the earlier instance";

function systemError(code, message = code) {
  return Object.assign(new Error(message), { code });
}

function createTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "netcatty-lock-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * A real profile directory with the lock files of an earlier instance.
 *
 * - `links` replaces link targets; null leaves the file out.
 * - `processes` maps a PID to its executable name (null: not readable) or to the
 *   error of kill(pid, 0). Every other PID is dead.
 * - `lockResults` are the results of the successive lock requests.
 */
function createHarness(t, {
  links = {},
  processes = {},
  socketState = "ECONNREFUSED",
  lockResults = [false, true],
  ...overrides
} = {}) {
  const root = createTempDir(t);
  const userData = path.join(root, "userData");
  const temp = path.join(root, "temp");
  const socketTarget = path.join(temp, "scoped_dirAbCdEf", "SingletonSocket");
  fs.mkdirSync(userData);
  fs.mkdirSync(path.dirname(socketTarget), { recursive: true });
  fs.writeFileSync(socketTarget, SOCKET_CONTENT);
  fs.writeFileSync(path.join(userData, "Local State"), "{}");

  const h = {
    userData,
    temp,
    socketTarget,
    diagnostics: [],
    // What was in the profile at each lock request.
    requests: [],
    replaceLink(name, target) {
      const filePath = path.join(userData, name);
      if (name in h.files()) fs.unlinkSync(filePath);
      if (target !== null) fs.symlinkSync(target, filePath);
    },
    files: () => Object.fromEntries(fs.readdirSync(userData).sort().map((name) => {
      const filePath = path.join(userData, name);
      return [name, fs.lstatSync(filePath).isSymbolicLink() ? fs.readlinkSync(filePath) : "not a link"];
    })),
    acquire: () => acquireSingleInstanceLock({
      app: { getPath: (name) => ({ userData, temp })[name], getVersion: () => "2.2.6" },
      requestLock: () => {
        h.requests.push(h.files());
        return lockResults[h.requests.length - 1];
      },
      captureDiagnostic: (...entry) => h.diagnostics.push(entry),
      platform: "darwin",
      hostname: "Dmac.local",
      pid: OWN_PID,
      execPath: "/Applications/Netcatty.app/Contents/MacOS/Netcatty",
      signalProcess: (pid, signal) => {
        assert.equal(signal, 0, "only ask whether the process exists");
        if (!(pid in processes)) throw systemError("ESRCH");
        if (processes[pid] instanceof Error) throw processes[pid];
      },
      readExecutableName: (pid) => processes[pid],
      probeSocket: () => socketState,
      sleep: () => {},
      ...overrides,
    }),
  };
  for (const [name, target] of Object.entries({
    SingletonLock: `Dmac.local-${HOLDER_PID}`,
    SingletonSocket: socketTarget,
    SingletonCookie: "1234567890123456789",
    ...links,
  })) {
    h.replaceLink(name, target);
  }
  return h;
}

posixTest("a free lock is taken without looking at any file", (t) => {
  // This app has no getPath, so any lookup would throw.
  const h = createHarness(t, { lockResults: [true], app: {} });
  const before = h.files();
  assert.deepEqual(h.acquire(), { gotLock: true, failure: null });
  assert.deepEqual(h.files(), before);
  assert.deepEqual(h.diagnostics, []);
});

posixTest("Windows keeps quitting after one request without looking at any file", (t) => {
  const h = createHarness(t, { lockResults: [false], platform: "win32", app: {} });
  const before = h.files();
  assert.deepEqual(h.acquire(), { gotLock: false, failure: null });
  assert.equal(h.requests.length, 1);
  assert.deepEqual(h.files(), before);
  assert.deepEqual(h.diagnostics, []);
});

for (const [name, options] of Object.entries({
  "packaged app": { processes: { [HOLDER_PID]: "Netcatty" } },
  "unpackaged app on macOS": {
    processes: { [HOLDER_PID]: "Electron" },
    execPath: "/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
  },
  "unpackaged app on Linux": {
    platform: "linux",
    processes: { [HOLDER_PID]: "electron" },
    execPath: "/repo/node_modules/electron/dist/electron",
  },
  "app that started under another hostname": {
    links: { SingletonLock: `Dmac-2.local-${HOLDER_PID}` },
    processes: { [HOLDER_PID]: "Netcatty" },
  },
  "app that is starting and has no socket yet": {
    links: { SingletonSocket: null, SingletonCookie: null },
    processes: { [HOLDER_PID]: "Netcatty" },
  },
  "listening socket without a lock": { links: { SingletonLock: null }, socketState: "listening" },
  "listening socket with a corrupt lock": { links: { SingletonLock: "garbage" }, socketState: "listening" },
  "listening socket with the PID of another program": {
    processes: { [HOLDER_PID]: "Safari" },
    socketState: "listening",
  },
  "socket with a full queue": { socketState: "EAGAIN" },
})) {
  posixTest(`a running instance keeps its lock, with no retry, log entry or error box: ${name}`, (t) => {
    const h = createHarness(t, { lockResults: [false], ...options });
    const before = h.files();
    assert.deepEqual(h.acquire(), { gotLock: false, failure: null });
    assert.equal(h.requests.length, 1);
    assert.deepEqual(h.files(), before);
    assert.deepEqual(h.diagnostics, []);
  });
}

for (const [name, processState, options] of [
  ["the PID is gone", "dead", {}],
  ["another program has the PID", "other-program", { processes: { [HOLDER_PID]: "Safari" } }],
  ["a helper process has the PID", "other-program", {
    processes: { [HOLDER_PID]: "Netcatty Helper (Renderer)" },
  }],
  ["another user has the PID", "other-user", { processes: { [HOLDER_PID]: systemError("EPERM") } }],
  ["this launch has the PID", "self", {
    links: { SingletonLock: `Dmac.local-${OWN_PID}` },
    processes: { [OWN_PID]: "Netcatty" },
  }],
  ["the hostname changed and the socket is gone", "dead", {
    links: {
      SingletonLock: `Dmac-2.local-${HOLDER_PID}`,
      SingletonSocket: "/nonexistent/scoped_dirGone/SingletonSocket",
    },
  }],
  ["the lock has no PID", "unknown", { links: { SingletonLock: "garbage" } }],
  ["the lock is missing", "unknown", { links: { SingletonLock: null } }],
  ["only the lock is left", "dead", { links: { SingletonSocket: null, SingletonCookie: null } }],
]) {
  posixTest(`stale lock files are removed before a single retry: ${name}`, (t) => {
    const h = createHarness(t, options);
    assert.deepEqual(h.acquire(), { gotLock: true, failure: null });
    assert.equal(h.requests.length, 2);
    assert.deepEqual(h.requests[1], { "Local State": "not a link" });
    assert.equal(fs.readFileSync(h.socketTarget, "utf8"), SOCKET_CONTENT, "link targets stay");
    assert.equal(h.diagnostics.length, 1);
    const { outcome, inspections } = h.diagnostics[0][2];
    assert.equal(outcome, "recovered");
    assert.equal(inspections[0].lock.process.state, processState);
  });
}

posixTest("a regular file in place of the lock is removed as well", (t) => {
  const h = createHarness(t, { links: { SingletonLock: null } });
  fs.writeFileSync(path.join(h.userData, "SingletonLock"), "");
  assert.deepEqual(h.acquire(), { gotLock: true, failure: null });
  assert.deepEqual(h.requests[1], { "Local State": "not a link" });
});

posixTest("the diagnostic has every finding but not the socket cookie", (t) => {
  const h = createHarness(t, {
    links: { SingletonLock: `Dmac-2.local-${HOLDER_PID}` },
    processes: { [HOLDER_PID]: "Safari" },
  });
  h.acquire();
  const inspection = {
    owner: "none",
    lock: {
      type: "symlink",
      target: `Dmac-2.local-${HOLDER_PID}`,
      pid: HOLDER_PID,
      hostnameMatches: false,
      process: { state: "other-program", executable: "Safari" },
    },
    socket: { type: "symlink", target: h.socketTarget, state: "ECONNREFUSED" },
    cookie: { type: "symlink" },
  };
  assert.deepEqual(h.diagnostics, [[
    "single-instance-lock",
    "Got the single-instance lock on the second attempt",
    {
      outcome: "recovered",
      appVersion: "2.2.6",
      hostname: "Dmac.local",
      directories: { userDataDir: h.userData, userData: "ok", tempDir: h.temp, temp: "ok" },
      inspections: [inspection, inspection],
      removal: { SingletonLock: "removed", SingletonSocket: "removed", SingletonCookie: "removed" },
    },
  ]]);
});

posixTest("an instance that finishes starting while we wait receives the launch", (t) => {
  const processes = {};
  const h = createHarness(t, {
    processes,
    lockResults: [false, false],
    sleep: () => {
      processes[7777] = "Netcatty";
      h.replaceLink("SingletonLock", "Dmac.local-7777");
    },
  });
  assert.deepEqual(h.acquire(), { gotLock: false, failure: null });
  assert.equal(h.requests.length, 2);
  assert.equal(h.files().SingletonLock, "Dmac.local-7777");
  assert.equal(h.diagnostics[0][2].outcome, "handed-off");
  assert.deepEqual(h.diagnostics[0][2].removal, {});
});

posixTest("a lock that another launch creates just before the cleanup is kept", (t) => {
  const processes = {};
  let probes = 0;
  const h = createHarness(t, {
    processes,
    lockResults: [false, false],
    // The socket is checked last, so this lands between the second look and the cleanup.
    probeSocket: () => {
      probes += 1;
      if (probes === 2) {
        processes[7777] = "Netcatty";
        h.replaceLink("SingletonLock", "Dmac.local-7777");
      }
      return "ECONNREFUSED";
    },
  });
  assert.deepEqual(h.acquire(), { gotLock: false, failure: null });
  assert.equal(h.files().SingletonLock, "Dmac.local-7777");
  assert.equal(h.diagnostics[0][2].removal.SingletonLock, "changed, kept");
});

posixTest("a file that another launch removes first is not an error", (t) => {
  const h = createHarness(t, {
    fsModule: {
      ...fs,
      unlinkSync: (filePath) => {
        fs.unlinkSync(filePath);
        if (path.basename(filePath) === "SingletonSocket") fs.unlinkSync(filePath);
      },
    },
  });
  assert.deepEqual(h.acquire(), { gotLock: true, failure: null });
  assert.deepEqual(h.diagnostics[0][2].removal, {
    SingletonLock: "removed",
    SingletonSocket: "already gone",
    SingletonCookie: "removed",
  });
});

for (const [name, options] of Object.entries({
  "executable name not readable": { processes: { [HOLDER_PID]: null } },
  "unexpected error for the PID": { processes: { [HOLDER_PID]: systemError("EINVAL") } },
  "no answer from the socket in time": { socketState: "timeout" },
})) {
  posixTest(`a possible owner keeps its files, but the failure is reported: ${name}`, (t) => {
    const h = createHarness(t, { lockResults: [false, false], ...options });
    const before = h.files();
    const { gotLock, failure } = h.acquire();
    assert.equal(gotLock, false);
    assert.match(failure.message, /could not be replaced/);
    assert.equal(h.requests.length, 2);
    assert.deepEqual(h.files(), before);
    assert.equal(h.diagnostics[0][2].outcome, "failed");
    assert.equal(h.diagnostics[0][2].inspections.length, 3);
  });
}

posixTest("a lock path that cannot be removed is reported", (t) => {
  const h = createHarness(t, { links: { SingletonLock: null }, lockResults: [false, false] });
  fs.mkdirSync(path.join(h.userData, "SingletonLock"));
  const { gotLock, failure } = h.acquire();
  assert.equal(gotLock, false);
  assert.equal(failure.title, "Netcatty could not start");
  assert.match(failure.message, /could not be replaced/);
  assert.ok(failure.message.includes(h.userData));
  const { removal } = h.diagnostics[0][2];
  // Linux says EISDIR, macOS EPERM.
  assert.match(removal.SingletonLock, /^E(ISDIR|PERM): /);
  assert.equal(removal.SingletonSocket, "removed");
});

posixTest("a data folder that rejects files is named as the cause", (t) => {
  const h = createHarness(t, {
    lockResults: [false, false],
    fsModule: {
      ...fs,
      symlinkSync: () => { throw systemError("EACCES", "EACCES: permission denied, symlink 'probe' -> '/x'"); },
    },
  });
  const { failure } = h.acquire();
  assert.ok(failure.message.includes(
    `The data folder cannot be written to (EACCES: permission denied):\n${h.userData}\n`,
  ));
  assert.doesNotMatch(failure.message, /crash-logs/, "the log cannot be written either");
});

posixTest("a temporary folder that rejects files is named as the cause", (t) => {
  const h = createHarness(t, {
    lockResults: [false, false],
    fsModule: {
      ...fs,
      mkdtempSync: () => { throw systemError("ENOSPC", "ENOSPC: no space left on device, mkdtemp '/x'"); },
    },
  });
  const { failure } = h.acquire();
  assert.ok(failure.message.includes(
    `The temporary folder cannot be written to (ENOSPC: no space left on device):\n${h.temp}\n`,
  ));
  assert.ok(failure.message.endsWith(path.join(h.userData, "crash-logs")));
  assert.equal(h.diagnostics[0][2].directories.temp, "ENOSPC: no space left on device");
});

posixTest("a fault in the recovery is reported instead of thrown", (t) => {
  const h = createHarness(t, { sleep: () => { throw new Error("no shared memory"); } });
  const before = h.files();
  const { gotLock, failure } = h.acquire();
  assert.equal(gotLock, false);
  assert.equal(failure.title, "Netcatty could not start");
  assert.deepEqual(h.files(), before);
  const [[source, message, { error }]] = h.diagnostics;
  assert.deepEqual([source, message], ["single-instance-lock", "Lock recovery failed"]);
  assert.match(error, /no shared memory/);
});

posixTest("a real process holds the lock until it exits", async (t) => {
  const dir = createTempDir(t);
  // The same executable as this process, as with two launches of the app.
  const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  t.after(() => holder.kill("SIGKILL"));
  await once(holder, "spawn");
  fs.symlinkSync(`${os.hostname()}-${holder.pid}`, path.join(dir, "SingletonLock"));

  let requests = 0;
  const acquire = () => acquireSingleInstanceLock({
    app: { getPath: () => dir },
    requestLock: () => {
      requests += 1;
      return !fs.readdirSync(dir).includes("SingletonLock");
    },
    captureDiagnostic: () => {},
  });
  assert.deepEqual(acquire(), { gotLock: false, failure: null });
  assert.equal(requests, 1);

  holder.kill("SIGKILL");
  await once(holder, "exit");
  assert.deepEqual(acquire(), { gotLock: true, failure: null });
  assert.equal(requests, 3);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("parseLockTarget splits at the last dash and rejects anything that is not a PID", () => {
  assert.deepEqual(parseLockTarget("Dmac.local-5151"), { hostname: "Dmac.local", pid: 5151 });
  assert.deepEqual(parseLockTarget("my-mac-2.local-77"), { hostname: "my-mac-2.local", pid: 77 });
  for (const target of [
    undefined, "", "Dmac.local", "-5151", "Dmac.local-", "Dmac.local-12a", "Dmac.local- 12",
    "Dmac.local-0", "Dmac.local-4294967295",
  ]) {
    assert.equal(parseLockTarget(target), null, String(target));
  }
});

test("isSameHost ignores case, a final dot and the .local suffix", () => {
  for (const name of ["Dmac.local", "dmac.LOCAL", "Dmac.local.", "Dmac"]) {
    assert.equal(isSameHost("Dmac.local", name), true, name);
  }
  for (const name of ["Dmac-2.local", "Dmac.example.com", "local", ""]) {
    assert.equal(isSameHost("Dmac.local", name), false, name);
  }
});

test("readExecutableName reads the macOS process name without its arguments", () => {
  const read = (execFile) => readExecutableName(HOLDER_PID, { platform: "darwin", execFile });
  let call;
  assert.equal(read((...args) => {
    call = args;
    return "/Applications/Netcatty.app/Contents/MacOS/Netcatty\n";
  }), "Netcatty");
  assert.deepEqual(call.slice(0, 2), ["/bin/ps", ["-ww", "-p", String(HOLDER_PID), "-o", "comm="]]);
  assert.ok(call[2].timeout > 0);

  const helper = "Netcatty Helper (Renderer)";
  assert.equal(read(() => `/Applications/Netcatty.app/Contents/MacOS/${helper}\n`), helper);
  assert.equal(read(() => "(Netcatty)\n"), "Netcatty");
  assert.equal(read(() => { throw Object.assign(new Error("no such process"), { status: 1 }); }), "");
  assert.equal(read(() => { throw systemError("ETIMEDOUT"); }), null);
});

test("readExecutableName reads the Linux executable, also after an update replaced it", () => {
  const read = (readlinkSync) => readExecutableName(HOLDER_PID, { platform: "linux", fsModule: { readlinkSync } });
  assert.equal(read((link) => {
    assert.equal(link, `/proc/${HOLDER_PID}/exe`);
    return "/opt/Netcatty/netcatty (deleted)";
  }), "netcatty");
  assert.equal(read(() => { throw systemError("ENOENT"); }), "");
  assert.equal(read(() => { throw systemError("EACCES"); }), null);
});

test("readExecutableName works with the real ps", { skip: !fs.existsSync("/bin/ps") }, async (t) => {
  const child = spawn("sleep", ["60"], { stdio: "ignore" });
  t.after(() => child.kill("SIGKILL"));
  await once(child, "spawn");
  assert.equal(readExecutableName(child.pid, { platform: "darwin" }), "sleep");
  child.kill("SIGKILL");
  await once(child, "exit");
  assert.equal(readExecutableName(child.pid, { platform: "darwin" }), "");
});

posixTest("probeUnixSocket tells a listening socket from a leftover", async (t) => {
  const dir = createTempDir(t);
  const [live, leftover, missing] = ["live", "leftover", "missing"].map((name) => path.join(dir, name));
  // Generous, because a busy test machine can be slow to start the worker.
  const probe = (socketPath) => probeUnixSocket(socketPath, 20_000);

  const server = net.createServer().listen(live);
  await once(server, "listening");
  assert.equal(probe(live), "listening");
  assert.equal(probeUnixSocket(live, 0), "timeout");

  // Closing removes the path it listened on, so the renamed file stays behind.
  fs.renameSync(live, leftover);
  server.close();
  await once(server, "close");
  assert.equal(probe(leftover), "ECONNREFUSED");
  assert.equal(probe(missing), "ENOENT");
});
