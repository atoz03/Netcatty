"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const test = require("node:test");

const {
  PLAN_MISSING_MESSAGE,
  createFleetService,
  createOutputBuffer,
  createSemaphore,
} = require("./fleetService.cjs");
const { FLEET_STATUS } = require("./fleetResults.cjs");

const tick = () => new Promise((resolve) => setImmediate(resolve));

async function waitUntil(predicate, label = "condition", attempts = 500) {
  for (let i = 0; i < attempts; i += 1) {
    if (predicate()) return;
    await tick();
  }
  throw new Error(`Timed out waiting for ${label}`);
}

/** Minimal sshConnectionPool stand-in with endpoint reuse and dial coordination. */
function createFakePool() {
  const transports = new Map();
  const pending = new Map();
  const leases = new Map();
  const stats = { borrowed: 0, returned: 0, joins: 0 };
  return {
    LEASE_KINDS: { exec: "exec" },
    stats,
    transports,
    leases,
    buildConnectionReuseEndpoint: (options) => ({
      key: `${options.username || ""}@${options.hostname}:${options.port || 22}`,
    }),
    findTransportByEndpoint: (endpoint) => {
      const transport = transports.get(endpoint.key);
      return transport && !transport.closed ? transport : null;
    },
    beginTransportDial(endpoint) {
      const existing = transports.get(endpoint.key);
      if (existing && !existing.closed) return { role: "reuse", transport: existing };
      const record = pending.get(endpoint.key);
      if (record) {
        stats.joins += 1;
        return { role: "join", key: endpoint.key, record };
      }
      let resolve;
      let reject;
      const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
      });
      promise.catch(() => {});
      const created = { promise, resolve, reject };
      pending.set(endpoint.key, created);
      return { role: "leader", key: endpoint.key, record: created };
    },
    waitForTransportDial: (coordination) => coordination.record.promise,
    completeTransportDial(coordination, transport) {
      pending.delete(coordination.key);
      transports.set(coordination.key, transport);
      coordination.record.resolve(transport);
    },
    failTransportDial(coordination, error) {
      pending.delete(coordination.key);
      coordination.record.reject(error);
    },
    borrowTransport(transport, { kind, holder }) {
      if (transport.closed) throw new Error("transport closed");
      assert.equal(kind, "exec");
      leases.set(holder, transport);
      stats.borrowed += 1;
    },
    returnTransport(holder) {
      if (leases.delete(holder)) stats.returned += 1;
    },
  };
}

function createPromptHandler() {
  const responses = [];
  return {
    responses,
    handleResponse(_event, response) {
      responses.push(response);
    },
  };
}

function finishStream(stream, { stdout = "", stderr = "", code = 0 } = {}) {
  if (stream.closed) return;
  if (stdout) stream.emit("data", Buffer.from(stdout));
  if (stderr) stream.stderr.emit("data", Buffer.from(stderr));
  stream.emit("exit", code);
  stream.closed = true;
  stream.emit("close", code);
}

/**
 * Fake SSH layer. `hosts[hostname]` may define:
 * - dial(sender, options): async hook before the transport exists (throw to fail);
 * - run(command, stream): drives the exec stream (default: echo ok, exit 0).
 */
function createFakeSsh(hosts = {}) {
  const pool = createFakePool();
  const calls = {
    dials: [],
    cancelled: [],
    commands: [],
    activeDials: 0,
    maxActiveDials: 0,
    activeStreams: 0,
    maxActiveStreams: 0,
  };
  async function startConnection(event, options) {
    calls.dials.push(options);
    calls.activeDials += 1;
    calls.maxActiveDials = Math.max(calls.maxActiveDials, calls.activeDials);
    try {
      const host = hosts[options.hostname] || {};
      if (host.dial) await host.dial(event.sender, options);
      return { transport: { id: `t-${calls.dials.length}`, conn: { hostname: options.hostname } } };
    } finally {
      calls.activeDials -= 1;
    }
  }
  async function openExecStream(conn, command) {
    const host = hosts[conn.hostname] || {};
    if (host.openError) throw host.openError;
    const stream = new EventEmitter();
    stream.stderr = new EventEmitter();
    stream.written = [];
    stream.ended = false;
    stream.closed = false;
    stream.killed = false;
    stream.write = (data) => {
      stream.written.push(String(data));
      stream.emit("stdin", String(data));
      return true;
    };
    stream.end = () => {
      stream.ended = true;
    };
    calls.commands.push({ hostname: conn.hostname, command, stream });
    calls.activeStreams += 1;
    calls.maxActiveStreams = Math.max(calls.maxActiveStreams, calls.activeStreams);
    stream.once("close", () => {
      calls.activeStreams -= 1;
    });
    // Listeners attach in a promise continuation; drive the stream afterwards.
    setImmediate(() => {
      if (host.run) host.run(command, stream);
      else finishStream(stream, { stdout: "ok\n" });
    });
    return stream;
  }
  function terminateStream(stream) {
    stream.killed = true;
    if (stream.closed) return;
    stream.closed = true;
    stream.emit("close", null, "KILL");
  }
  return {
    pool,
    calls,
    verifier: createPromptHandler(),
    keyboard: createPromptHandler(),
    startConnection,
    cancelConnection: (sessionId) => calls.cancelled.push(sessionId),
    openExecStream,
    terminateStream,
  };
}

function createService(fake, overrides = {}) {
  const { limits, ...rest } = overrides;
  return createFleetService({
    startConnection: fake.startConnection,
    cancelConnection: fake.cancelConnection,
    pool: fake.pool,
    hostKeyVerifier: fake.verifier,
    keyboardInteractiveHandler: fake.keyboard,
    openExecStream: fake.openExecStream,
    terminateStream: fake.terminateStream,
    isUnsupportedTransport: async () => false,
    limits: { sweepIntervalMs: 0, ...limits },
    ...rest,
  });
}

function plan(hostId, hostname, extra = {}) {
  return {
    hostId,
    label: extra.label ?? hostId,
    options: { hostname, username: "ops", port: 22, password: extra.password ?? `pw-${hostId}-secret` },
    ...(extra.sudoPassword ? { sudoPassword: extra.sudoPassword } : {}),
  };
}

test("prepare stores plans, rejects malformed ones per host, and never echoes secrets", () => {
  const service = createService(createFakeSsh());
  const result = service.prepare({
    plans: [
      plan("h1", "web-1"),
      { hostId: "h2", options: {} },
      { hostId: "", options: { hostname: "x" } },
      { hostId: "h3" },
    ],
  });
  assert.equal(result.ok, true);
  assert.equal(result.prepared, 1);
  assert.deepEqual(result.rejected.map((entry) => entry.hostId), ["h2", "", "h3"]);
  assert.equal(JSON.stringify(result).includes("secret"), false);
  assert.equal(service.stats().plans, 1);
  assert.deepEqual(service.invalidate("vault changed"), { ok: true, cleared: 1, reason: "vault changed" });
  assert.equal(service.stats().plans, 0);
});

test("exec runs on every host, groups identical output and reports a summary", async () => {
  const fake = createFakeSsh();
  const service = createService(fake);
  service.prepare({ plans: [plan("h1", "web-1"), plan("h2", "web-2"), plan("h3", "web-3")] });
  const result = await service.exec({ hostIds: ["h1", "h2", "h3"], command: "uptime", waitSec: 5 });
  assert.equal(result.ok, true);
  assert.equal(result.completed, true);
  assert.equal(result.state, "completed");
  assert.deepEqual(result.summary, { total: 3, ok: 3 });
  assert.equal(result.groups.length, 1);
  assert.equal(result.groups[0].hostCount, 3);
  assert.equal(result.groups[0].stdout, "ok\n");
  assert.deepEqual(fake.calls.commands.map((call) => call.command), ["uptime", "uptime", "uptime"]);
  for (const dial of fake.calls.dials) {
    assert.equal(dial._monitorMode, true);
    assert.equal(dial.reuseTransport, false);
    assert.equal(dial.sshDebugLogEnabled, false);
  }
  assert.equal(fake.pool.stats.borrowed, 3);
  assert.equal(fake.pool.stats.returned, 3, "every exec lease is returned");
});

test("per-host failures are classified without failing the batch", async () => {
  const fake = createFakeSsh({
    "auth-host": { dial: async () => { throw new Error("All configured authentication methods failed"); } },
    "down-host": {
      dial: async () => {
        const error = new Error("connect ECONNREFUSED 10.0.0.9:22");
        error.code = "ECONNREFUSED";
        throw error;
      },
    },
    "bad-exit": { run: (_command, stream) => finishStream(stream, { stderr: "nope\n", code: 3 }) },
    "open-fails": { openError: new Error("Channel open failure") },
  });
  const service = createService(fake);
  service.prepare({
    plans: [plan("ok", "good"), plan("auth", "auth-host"), plan("down", "down-host"), plan("exit", "bad-exit"), plan("open", "open-fails")],
  });
  const result = await service.exec({ hostIds: ["ok", "auth", "down", "exit", "open", "missing"], command: "true", waitSec: 5 });
  assert.equal(result.ok, true);
  const statusOf = (host) => result.groups.find((group) => group.hosts.includes(host))?.status;
  assert.equal(statusOf("ok"), FLEET_STATUS.OK);
  assert.equal(statusOf("auth"), FLEET_STATUS.AUTH_FAILED);
  assert.equal(statusOf("down"), FLEET_STATUS.UNREACHABLE);
  assert.equal(statusOf("exit"), FLEET_STATUS.NONZERO);
  assert.equal(result.groups.find((group) => group.hosts.includes("exit")).exitCode, 3);
  assert.equal(statusOf("open"), FLEET_STATUS.ERROR);
  assert.equal(statusOf("missing"), FLEET_STATUS.ERROR);
  assert.equal(result.groups.find((group) => group.hosts.includes("missing")).error, PLAN_MISSING_MESSAGE);
  assert.equal(result.summary.total, 6);
});

test("unknown host keys are trusted on first use and recorded; changed keys hard-fail", async () => {
  let changedRequest = 0;
  const fake = createFakeSsh({
    "new-host": {
      dial: async (sender) => {
        sender.send("netcatty:host-key:verify", {
          requestId: "hk-1",
          status: "unknown",
          hostname: "new-host",
          port: 22,
          keyType: "ssh-ed25519",
          fingerprint: "SHA256:first",
        });
        await tick();
      },
    },
    "changed-host": {
      dial: async (sender) => {
        changedRequest += 1;
        sender.send("netcatty:host-key:verify", {
          requestId: `hk-c${changedRequest}`,
          status: "changed",
          hostname: "changed-host",
          port: 22,
          keyType: "ssh-ed25519",
          fingerprint: "SHA256:other",
        });
        await tick();
        throw new Error("Host key verification failed");
      },
    },
  });
  const service = createService(fake);
  service.prepare({ plans: [plan("n", "new-host"), plan("c", "changed-host")] });
  const result = await service.exec({ hostIds: ["n", "c"], command: "id", waitSec: 5 });
  const byRequest = Object.fromEntries(fake.verifier.responses.map((response) => [response.requestId, response]));
  assert.equal(byRequest["hk-1"].accept, true);
  assert.equal(byRequest["hk-1"].addToKnownHosts, false, "the renderer records TOFU keys, not the worker");
  assert.equal(byRequest["hk-c1"].accept, false);
  const statusOf = (host) => result.groups.find((group) => group.hosts.includes(host))?.status;
  assert.equal(statusOf("n"), FLEET_STATUS.OK);
  assert.equal(statusOf("c"), FLEET_STATUS.HOST_KEY_CHANGED);
  assert.deepEqual(result.recordedHostKeys, [
    { hostname: "new-host", port: 22, keyType: "ssh-ed25519", fingerprint: "SHA256:first" },
  ]);
});

test("a different key for a host trusted earlier in this session is refused", async () => {
  let fingerprint = "SHA256:one";
  const fake = createFakeSsh({
    flip: {
      dial: async (sender) => {
        sender.send("netcatty:host-key:verify", {
          requestId: fingerprint,
          status: "unknown",
          hostname: "flip",
          port: 22,
          keyType: "ssh-ed25519",
          fingerprint,
        });
        await tick();
        if (fingerprint === "SHA256:two") throw new Error("Host denied (verification failed)");
      },
    },
  });
  const service = createService(fake);
  service.prepare({ plans: [plan("f", "flip")] });
  const first = await service.exec({ hostIds: ["f"], command: "true", waitSec: 5 });
  assert.equal(first.summary.ok, 1);
  // Force a new dial with a different key.
  fake.pool.transports.clear();
  fingerprint = "SHA256:two";
  const second = await service.exec({ hostIds: ["f"], command: "true", waitSec: 5 });
  assert.equal(second.groups[0].status, FLEET_STATUS.HOST_KEY_CHANGED);
  assert.equal(fake.verifier.responses.at(-1).accept, false);
});

test("interactive authentication prompts are cancelled and reported", async () => {
  const fake = createFakeSsh({
    otp: {
      dial: async (sender) => {
        sender.send("netcatty:keyboard-interactive", { requestId: "kbd-1", prompts: [{ prompt: "OTP:" }] });
        await tick();
        throw new Error("All configured authentication methods failed");
      },
    },
  });
  const service = createService(fake);
  service.prepare({ plans: [plan("o", "otp")] });
  const result = await service.exec({ hostIds: ["o"], command: "true", waitSec: 5 });
  assert.equal(result.groups[0].status, FLEET_STATUS.AUTH_INTERACTIVE_REQUIRED);
  assert.deepEqual(fake.keyboard.responses, [{ requestId: "kbd-1", cancelled: true, responses: [] }]);
});

test("job concurrency, dial concurrency and the global limit are enforced", async () => {
  const open = [];
  const hosts = {};
  for (let i = 0; i < 6; i += 1) {
    hosts[`slow-${i}`] = {
      dial: async () => { await tick(); await tick(); },
      run: (_command, stream) => open.push(stream),
    };
  }
  const fake = createFakeSsh(hosts);
  const service = createService(fake, { limits: { dialConcurrency: 1 } });
  service.prepare({ plans: Object.keys(hosts).map((hostname, i) => plan(`s${i}`, hostname)) });
  const pending = service.exec({ hostIds: Object.keys(hosts).map((_, i) => `s${i}`), command: "sleep 1", concurrency: 2, waitSec: 30 });
  for (let finished = 0; finished < 6; finished += 1) {
    // Let the scheduler fill every free slot before releasing one.
    await waitUntil(() => open.length >= Math.min(2, 6 - finished), `stream ${finished}`);
    for (let i = 0; i < 5; i += 1) await tick();
    assert.ok(fake.calls.activeStreams <= 2, "never more than `concurrency` commands at once");
    finishStream(open.shift(), { stdout: "done\n" });
  }
  const result = await pending;
  assert.equal(result.summary.ok, 6);
  assert.equal(fake.calls.maxActiveStreams, 2);
  assert.equal(fake.calls.maxActiveDials, 1, "dial semaphore is respected");
});

test("each transport is limited to channelsPerTransport concurrent channels", async () => {
  const fake = createFakeSsh();
  const service = createService(fake, { limits: { channelsPerTransport: 2 } });
  service.prepare({ plans: [plan("h", "shared")] });
  let active = 0;
  let maxActive = 0;
  const gates = [];
  const runs = Array.from({ length: 5 }, () => service.withHostTransport("h", undefined, async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => gates.push(resolve));
    active -= 1;
  }));
  for (let released = 0; released < 5; released += 1) {
    await waitUntil(() => gates.length > 0, "channel slot");
    assert.ok(active <= 2);
    gates.shift()();
  }
  await Promise.all(runs);
  assert.equal(maxActive, 2);
  assert.equal(fake.calls.dials.length, 1, "concurrent users share one dial");
});

test("transports are reused across requests to the same endpoint", async () => {
  const fake = createFakeSsh({ reuse: { dial: async () => { await tick(); } } });
  const service = createService(fake);
  service.prepare({ plans: [plan("a", "reuse"), plan("b", "reuse")] });
  const result = await service.exec({ hostIds: ["a", "b"], command: "hostname", waitSec: 5 });
  assert.equal(result.summary.ok, 2);
  await service.exec({ hostIds: ["a"], command: "hostname", waitSec: 5 });
  assert.equal(fake.calls.dials.length, 1, "same user@host:port dials once");
  assert.equal(fake.pool.stats.joins, 1, "the second host joined the in-flight dial");
});

test("long commands hand off to a background job that can be polled to completion", async () => {
  const open = [];
  const fake = createFakeSsh({ long: { run: (_command, stream) => open.push(stream) } });
  const service = createService(fake);
  service.prepare({ plans: [plan("l", "long")] });
  const first = await service.exec({ hostIds: ["l"], command: "make -j8", waitSec: 0 });
  assert.equal(first.ok, true);
  assert.equal(first.completed, false);
  assert.equal(first.state, "running");
  assert.match(first.hint, /fleet_job/);
  assert.equal(first.groups[0].status, FLEET_STATUS.RUNNING);
  assert.equal(first.groups[0].stdout, undefined, "no partial output for running hosts");

  const listed = await service.job({ action: "list" });
  assert.equal(listed.jobs.length, 1);
  assert.equal(listed.jobs[0].counts.running, 1);

  await waitUntil(() => open.length === 1, "long stream");
  const poll = service.job({ action: "poll", jobId: first.jobId, waitSec: 30 });
  finishStream(open[0], { stdout: "built\n" });
  const done = await poll;
  assert.equal(done.completed, true);
  assert.equal(done.groups[0].status, FLEET_STATUS.OK);
  assert.equal(done.groups[0].stdout, "built\n");
  assert.equal((await service.job({ action: "poll", jobId: "fj-missing" })).code, "JOB_NOT_FOUND");
});

test("stopping a job kills its channels and reports cancelled hosts", async () => {
  const open = [];
  const fake = createFakeSsh({ hang: { run: (_command, stream) => open.push(stream) } });
  const service = createService(fake);
  service.prepare({ plans: [plan("x", "hang")] });
  const started = await service.exec({ hostIds: ["x"], command: "tail -f /var/log/syslog", waitSec: 0 });
  await waitUntil(() => open.length === 1, "hang stream");
  const stopped = await service.job({ action: "stop", jobId: started.jobId });
  assert.equal(open[0].killed, true);
  assert.equal(stopped.state, "cancelled");
  assert.equal(stopped.groups[0].status, FLEET_STATUS.CANCELLED);
});

test("cancelAll only touches jobs owned by the requested scope", async () => {
  const open = [];
  const fake = createFakeSsh({ hang: { run: (_command, stream) => open.push(stream) } });
  const service = createService(fake);
  service.prepare({ plans: [plan("x", "hang"), plan("y", "hang")] });
  const external = await service.exec({ hostIds: ["x"], command: "sleep 100", waitSec: 0, owner: "__external_mcp__" });
  const chat = await service.exec({ hostIds: ["y"], command: "sleep 100", waitSec: 0, owner: "chat-1" });
  await waitUntil(() => open.length === 2, "both streams");
  assert.deepEqual(service.cancelAll("External MCP was disabled.", { owner: "__external_mcp__" }), { ok: true, cancelledJobs: 1 });
  const externalSnap = await service.job({ action: "poll", jobId: external.jobId, waitSec: 5 });
  assert.equal(externalSnap.groups[0].status, FLEET_STATUS.CANCELLED);
  const chatSnap = await service.job({ action: "poll", jobId: chat.jobId });
  assert.equal(chatSnap.completed, false, "other scopes keep running");
  assert.deepEqual(service.cancelAll("all", { notOwner: "__external_mcp__" }), { ok: true, cancelledJobs: 1 });
});

test("jobs are private to their owner scope", async () => {
  const fake = createFakeSsh();
  const service = createService(fake);
  service.prepare({ plans: [plan("h", "host")] });
  const run = await service.exec({ hostIds: ["h"], command: "true", waitSec: 5, owner: "chat-a" });
  assert.equal((await service.job({ action: "poll", jobId: run.jobId, owner: "chat-b" })).code, "JOB_NOT_FOUND");
  assert.equal((await service.job({ action: "poll", jobId: run.jobId, owner: "chat-a" })).ok, true);
  assert.equal((await service.job({ action: "list", owner: "chat-b" })).jobs.length, 0);
});

test("commands exceeding timeoutSec are killed and reported as timeout", async () => {
  const open = [];
  const fake = createFakeSsh({ hang: { run: (_command, stream) => open.push(stream) } });
  const service = createService(fake, {
    // Shrink the 1s minimum command timeout so the test stays fast.
    setTimeoutFn: (fn, ms) => setTimeout(fn, ms >= 1000 && ms < 5000 ? 5 : ms),
  });
  service.prepare({ plans: [plan("t", "hang")] });
  const result = await service.exec({ hostIds: ["t"], command: "sleep 999", timeoutSec: 1, waitSec: 30 });
  assert.equal(result.groups[0].status, FLEET_STATUS.TIMEOUT);
  assert.equal(open[0].killed, true);
});

test("output beyond the ring buffer is truncated and kept out of identical-output groups", async () => {
  const big = `${"x".repeat(400)}\nlast line\n`;
  const fake = createFakeSsh({
    a: { run: (_command, stream) => finishStream(stream, { stdout: big }) },
    b: { run: (_command, stream) => finishStream(stream, { stdout: big }) },
    c: { run: (_command, stream) => finishStream(stream, { stdout: "different\n" }) },
  });
  const service = createService(fake, { limits: { ringBufferChars: 100 } });
  service.prepare({ plans: [plan("a", "a"), plan("b", "b"), plan("c", "c")] });
  const result = await service.exec({ hostIds: ["a", "b", "c"], command: "cat big", waitSec: 5 });
  const truncated = result.groups.filter((group) => group.truncated);
  assert.equal(truncated.length, 2, "truncated tails are not merged");
  assert.ok(truncated.every((group) => group.stdout.endsWith("last line\n") && group.stdout.length <= 100));
  assert.equal(result.groups.find((group) => group.hosts.includes("c")).stdout, "different\n");
});

test("responses stay within maxResponseChars for many distinct outputs", async () => {
  const hosts = {};
  for (let i = 0; i < 40; i += 1) {
    hosts[`n${i}`] = { run: (_command, stream) => finishStream(stream, { stdout: `${i}:${"y".repeat(3000)}\n` }) };
  }
  const fake = createFakeSsh(hosts);
  const service = createService(fake);
  service.prepare({ plans: Object.keys(hosts).map((hostname) => plan(hostname, hostname)) });
  const result = await service.exec({ hostIds: Object.keys(hosts), command: "dump", waitSec: 5, maxResponseChars: 16 * 1024 });
  assert.equal(result.summary.ok, 40);
  assert.equal(result.responseTruncated, true);
  assert.ok(JSON.stringify(result.groups).length <= 16 * 1024);
});

test("plans expire after the idle TTL and are refreshed on use", async () => {
  let clock = 1_000_000;
  const fake = createFakeSsh();
  const service = createService(fake, { now: () => clock, limits: { planTtlMs: 1000 } });
  service.prepare({ plans: [plan("p", "host")] });
  clock += 900;
  assert.equal((await service.exec({ hostIds: ["p"], command: "true", waitSec: 5 })).summary.ok, 1);
  clock += 900;
  assert.equal((await service.exec({ hostIds: ["p"], command: "true", waitSec: 5 })).summary.ok, 1, "use extends the TTL");
  clock += 1001;
  const expired = await service.exec({ hostIds: ["p"], command: "true", waitSec: 5 });
  assert.equal(expired.groups[0].status, FLEET_STATUS.ERROR);
  assert.equal(expired.groups[0].error, PLAN_MISSING_MESSAGE);
  assert.equal(service.stats().plans, 0);
});

test("secrets from the plan are scrubbed from output and errors", async () => {
  const fake = createFakeSsh({
    leaky: { run: (_command, stream) => finishStream(stream, { stdout: "password=pw-l-secret\n", stderr: "sudo=sudo-pass-123\n", code: 1 }) },
  });
  const service = createService(fake);
  service.prepare({ plans: [plan("l", "leaky", { sudoPassword: "sudo-pass-123" })] });
  const result = await service.exec({ hostIds: ["l"], command: "env", waitSec: 5 });
  const text = JSON.stringify(result);
  assert.equal(text.includes("pw-l-secret"), false);
  assert.equal(text.includes("sudo-pass-123"), false);
  assert.match(result.groups[0].stdout, /\[REDACTED\]/);
});

function sudoHost({ expectPassword, needsPassword = true, gate = null }) {
  return {
    run: async (command, stream) => {
      const token = /<P:([0-9a-f]{32})>/.exec(command)?.[1];
      assert.ok(token, "the sudo wrapper carries the prompt sentinel");
      if (!needsPassword) {
        stream.stderr.emit("data", Buffer.from(`<R:${token}>\n`));
        setImmediate(() => finishStream(stream, { stdout: "root\n" }));
        return;
      }
      stream.on("stdin", (data) => {
        if (data !== `${expectPassword}\n`) {
          stream.stderr.emit("data", Buffer.from(`Sorry, try again.\n<P:${token}>`));
          return;
        }
        stream.stderr.emit("data", Buffer.from(`<R:${token}>\n`));
        setImmediate(() => finishStream(stream, { stdout: "root\n" }));
      });
      if (gate) await gate;
      stream.stderr.emit("data", Buffer.from(`<P:${token}>`));
    },
  };
}

test("sudo runs through the sentinel protocol with the stored password", async () => {
  const fake = createFakeSsh({
    sudo: sudoHost({ expectPassword: "sudo-pass-123" }),
    nopasswd: sudoHost({ needsPassword: false }),
    wrong: sudoHost({ expectPassword: "something-else" }),
    nopw: sudoHost({ expectPassword: "x" }),
  });
  const service = createService(fake);
  service.prepare({
    plans: [
      plan("s", "sudo", { sudoPassword: "sudo-pass-123" }),
      plan("n", "nopasswd", { sudoPassword: "sudo-pass-123" }),
      plan("w", "wrong", { sudoPassword: "sudo-pass-123" }),
      plan("m", "nopw"),
    ],
  });
  const result = await service.exec({ hostIds: ["s", "n", "w", "m"], command: "whoami", sudo: true, waitSec: 5 });
  const statusOf = (host) => result.groups.find((group) => group.hosts.includes(host))?.status;
  assert.equal(statusOf("s"), FLEET_STATUS.OK);
  assert.equal(statusOf("n"), FLEET_STATUS.OK);
  assert.equal(statusOf("w"), FLEET_STATUS.SUDO_FAILED);
  assert.equal(statusOf("m"), FLEET_STATUS.SUDO_PASSWORD_REQUIRED);
  const streams = Object.fromEntries(fake.calls.commands.map((call) => [call.hostname, call.stream]));
  assert.deepEqual(streams.sudo.written, ["sudo-pass-123\n"]);
  assert.deepEqual(streams.nopasswd.written, [], "NOPASSWD never sees the password");
  assert.equal(streams.wrong.written.length, 1, "a rejected password is never retried");
  assert.deepEqual(streams.nopw.written, []);
  assert.equal(JSON.stringify(result).includes("sudo-pass-123"), false);
});

test("a plan pushed without sudo keeps the sudo password for a sudo job's queued runs", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const fake = createFakeSsh({
    first: sudoHost({ expectPassword: "sudo-pw", gate }),
    second: sudoHost({ expectPassword: "sudo-pw" }),
  });
  const service = createService(fake);
  service.prepare({ plans: [plan("a", "first", { sudoPassword: "sudo-pw" }), plan("b", "second", { sudoPassword: "sudo-pw" })] });
  const started = await service.exec({ hostIds: ["a", "b"], command: "whoami", sudo: true, waitSec: 0, concurrency: 1 });
  assert.equal(started.state, "running");
  // Another call (fleet_files read, a plain fleet_exec) prepares the queued host meanwhile.
  service.prepare({ plans: [plan("b", "second")] });
  release();
  const done = await service.job({ action: "poll", jobId: started.jobId, waitSec: 5 });
  assert.deepEqual(done.summary, { total: 2, ok: 2 }, JSON.stringify(done.groups));
  const second = fake.calls.commands.find((call) => call.hostname === "second");
  assert.deepEqual(second.stream.written, ["sudo-pw\n"]);
  assert.equal(JSON.stringify(done).includes("sudo-pw"), false);
});

test("a sudo request with no saved password, or a different login, does not reuse an older sudo password", async () => {
  const fake = createFakeSsh({
    cleared: sudoHost({ expectPassword: "sudo-pw" }),
    relogin: sudoHost({ expectPassword: "sudo-pw" }),
  });
  const service = createService(fake);
  service.prepare({ plans: [plan("c", "cleared", { sudoPassword: "sudo-pw" }), plan("r", "relogin", { sudoPassword: "sudo-pw" })] });
  const relogin = plan("r", "relogin");
  service.prepare({
    plans: [
      { ...plan("c", "cleared"), sudoPassword: "" },
      { ...relogin, options: { ...relogin.options, username: "someone-else" } },
    ],
  });
  const result = await service.exec({ hostIds: ["c", "r"], command: "whoami", sudo: true, waitSec: 5 });
  assert.deepEqual(result.summary, { total: 2, [FLEET_STATUS.SUDO_PASSWORD_REQUIRED]: 2 }, JSON.stringify(result.groups));
  for (const call of fake.calls.commands) assert.deepEqual(call.stream.written, []);
});

test("skipped hosts from the renderer are reported with their status", async () => {
  const service = createService(createFakeSsh());
  service.prepare({ plans: [plan("h", "host")] });
  const result = await service.exec({
    hostIds: ["h"],
    command: "true",
    waitSec: 5,
    skipped: [
      { hostId: "tel", label: "telnet-box", status: FLEET_STATUS.UNSUPPORTED, error: "Telnet hosts are not supported." },
      { hostId: "otp", label: "otp-box", status: FLEET_STATUS.AUTH_INTERACTIVE_REQUIRED, error: "Needs OTP." },
      { hostId: "weird", status: "made-up", error: "?" },
    ],
  });
  const statusOf = (host) => result.groups.find((group) => group.hosts.includes(host))?.status;
  assert.equal(statusOf("h"), FLEET_STATUS.OK);
  assert.equal(statusOf("telnet-box"), FLEET_STATUS.UNSUPPORTED);
  assert.equal(statusOf("otp-box"), FLEET_STATUS.AUTH_INTERACTIVE_REQUIRED);
  assert.equal(statusOf("weird"), FLEET_STATUS.UNSUPPORTED);
});

test("single-channel servers and network devices are reported unsupported", async () => {
  const fake = createFakeSsh();
  const service = createService(fake, { isUnsupportedTransport: async () => true });
  service.prepare({ plans: [plan("r", "router")] });
  const result = await service.exec({ hostIds: ["r"], command: "show version", waitSec: 5 });
  assert.equal(result.groups[0].status, FLEET_STATUS.UNSUPPORTED);
  assert.equal(fake.calls.commands.length, 0);
});

test("argument validation and the active job cap", async () => {
  const open = [];
  const service = createService(createFakeSsh({ hang: { run: (_command, stream) => open.push(stream) } }), {
    limits: { maxActiveJobs: 1, maxCommandChars: 10 },
  });
  service.prepare({ plans: [plan("h", "hang")] });
  assert.equal((await service.exec({ hostIds: ["h"], command: "  " })).code, "INVALID_ARGUMENT");
  assert.equal((await service.exec({ hostIds: ["h"], command: "x".repeat(11) })).code, "INVALID_ARGUMENT");
  assert.equal((await service.exec({ hostIds: [], command: "ls" })).code, "NO_TARGETS");
  const first = await service.exec({ hostIds: ["h"], command: "sleep", waitSec: 0 });
  assert.equal(first.ok, true);
  assert.equal((await service.exec({ hostIds: ["h"], command: "sleep", waitSec: 0 })).code, "TOO_MANY_JOBS");
  service.dispose();
  await waitUntil(() => service.stats().activeJobs === 0, "dispose cancels jobs");
  assert.equal(service.stats().plans, 0);
});

test("finished jobs are swept after the retention window", async () => {
  let clock = 5_000_000;
  const service = createService(createFakeSsh(), { now: () => clock, limits: { jobRetentionMs: 1000 } });
  service.prepare({ plans: [plan("h", "host")] });
  const run = await service.exec({ hostIds: ["h"], command: "true", waitSec: 5 });
  assert.equal((await service.job({ action: "list" })).jobs.length, 1);
  clock += 1001;
  assert.equal((await service.job({ action: "poll", jobId: run.jobId })).code, "JOB_NOT_FOUND");
});

test("semaphore waits are FIFO and abortable; output buffer keeps the tail", async () => {
  const semaphore = createSemaphore(1);
  const release = await semaphore.acquire();
  const controller = new AbortController();
  const aborted = semaphore.acquire(controller.signal);
  const queued = semaphore.acquire();
  controller.abort(new Error("stop"));
  await assert.rejects(aborted, /stop/);
  release();
  const releaseQueued = await queued;
  assert.equal(semaphore.active, 1);
  releaseQueued();
  releaseQueued();
  assert.equal(semaphore.active, 0, "double release is ignored");

  const buffer = createOutputBuffer(10);
  buffer.append("0123456789abcdef");
  assert.equal(buffer.read(), "6789abcdef");
  assert.equal(buffer.truncated, true);
});
