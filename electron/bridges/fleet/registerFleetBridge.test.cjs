"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const {
  FLEET_CHANNELS,
  _setFleetBackendForTests,
  createLocalFleetRuntime,
  getFleetBackend,
  registerFleetBridge,
  sanitizePreparePayload,
} = require("./registerFleetBridge.cjs");

function createIpc() {
  const handlers = new Map();
  return {
    handlers,
    handle(channel, handler) {
      assert.equal(handlers.has(channel), false, `duplicate handler for ${channel}`);
      handlers.set(channel, handler);
    },
  };
}

test.afterEach(() => _setFleetBackendForTests(null));

test("prepare payloads keep only the fields the worker reads", () => {
  const sanitized = sanitizePreparePayload({
    plans: [
      { hostId: "h1", label: "web", options: { hostname: "10.0.0.1", password: "pw" }, sudoPassword: "sudo-pw", extra: "drop me" },
      { hostId: 42, options: {} },
      null,
      { hostId: "h2", options: "not an object" },
    ],
    other: true,
  });
  assert.deepEqual(sanitized, {
    plans: [
      { hostId: "h1", label: "web", options: { hostname: "10.0.0.1", password: "pw" }, sudoPassword: "sudo-pw" },
      { hostId: "h2", label: "", options: null },
    ],
  });
  assert.deepEqual(sanitizePreparePayload(undefined), { plans: [] });
});

test("main with a terminal worker exposes only prepare and forwards the rest to the worker", async () => {
  const ipc = createIpc();
  const requests = [];
  let running = true;
  const manager = {
    isRunning: () => running,
    request: async (channel, payload, options) => {
      requests.push([channel, payload, options]);
      return { ok: true, channel };
    },
  };
  const backend = registerFleetBridge(ipc, { terminalWorkerManager: manager });
  assert.deepEqual([...ipc.handlers.keys()], [FLEET_CHANNELS.prepare]);
  assert.equal(getFleetBackend(), backend);
  assert.equal(backend.kind, "worker");

  await ipc.handlers.get(FLEET_CHANNELS.prepare)({ sender: { id: 7 } }, { plans: [{ hostId: "h", options: { hostname: "x" }, junk: 1 }] });
  assert.deepEqual(requests[0], [FLEET_CHANNELS.prepare, { plans: [{ hostId: "h", label: "", options: { hostname: "x" } }] }, { webContentsId: 7 }]);

  await backend.call(FLEET_CHANNELS.exec, { command: "id" });
  assert.deepEqual(requests[1], [FLEET_CHANNELS.exec, { command: "id" }, {}]);

  running = false;
  assert.deepEqual(await backend.call(FLEET_CHANNELS.cancelAll, {}), { ok: true, cancelledJobs: 0, skipped: "worker-not-running" });
  assert.equal(requests.length, 2, "a stopped worker is not started just to cancel nothing");
});

test("the worker runtime serves every fleet channel locally", async () => {
  const ipc = createIpc();
  const calls = [];
  const fakeService = {
    prepare: (payload) => { calls.push(["prepare", payload]); return { ok: true, prepared: payload.plans.length, rejected: [] }; },
    exec: async (payload) => ({ ok: true, exec: payload.command }),
    job: async () => ({ ok: true, jobs: [] }),
    cancelAll: (reason, filter) => { calls.push(["cancelAll", reason, filter]); return { ok: true, cancelledJobs: 3 }; },
    invalidate: (reason) => { calls.push(["invalidate", reason]); return { ok: true, cleared: 1, reason }; },
    stats: () => ({ ok: true, plans: 1 }),
    withHostTransport: async () => {},
    drainHostKeyRecords: () => [],
  };
  registerFleetBridge(ipc, { exposeAllChannels: true, createService: () => fakeService });
  assert.deepEqual([...ipc.handlers.keys()].sort(), Object.values(FLEET_CHANNELS).sort());
  const prepared = await ipc.handlers.get(FLEET_CHANNELS.prepare)({}, { plans: [{ hostId: "h", options: { hostname: "x" }, secretExtra: "drop" }] });
  assert.equal(prepared.prepared, 1);
  assert.deepEqual(calls[0][1], { plans: [{ hostId: "h", label: "", options: { hostname: "x" } }] });
  assert.equal((await ipc.handlers.get(FLEET_CHANNELS.exec)({}, { command: "uptime" })).exec, "uptime");
  const cancelled = await ipc.handlers.get(FLEET_CHANNELS.cancelAll)({}, { reason: "stop", owner: "__external_mcp__", invalidate: true, bogus: 1 });
  assert.deepEqual(cancelled, { ok: true, cancelledJobs: 3, cancelledRequests: 0 });
  assert.deepEqual(calls.slice(1), [
    ["cancelAll", "stop", { owner: "__external_mcp__" }],
    ["invalidate", "stop"],
  ]);
});

test("the Electron main process without a worker keeps exec/job/files off real IPC", async () => {
  const ipc = createIpc();
  const runtime = registerFleetBridge(ipc, {
    exposeAllChannels: false,
    createService: () => ({
      prepare: () => ({ ok: true, prepared: 0, rejected: [] }),
      exec: async () => ({ ok: true, ran: true }),
      cancelAll: () => ({ ok: true, cancelledJobs: 0 }),
      invalidate: () => ({ ok: true }),
      stats: () => ({ ok: true }),
      drainHostKeyRecords: () => [],
    }),
  });
  assert.deepEqual([...ipc.handlers.keys()], [FLEET_CHANNELS.prepare]);
  assert.equal((await runtime.call(FLEET_CHANNELS.exec, {})).ran, true, "the controller still reaches the runtime directly");
});

test("control calls before any fleet use do not build the service", async () => {
  let built = 0;
  const runtime = createLocalFleetRuntime({ createService: () => { built += 1; return {}; } });
  assert.deepEqual(await runtime.call(FLEET_CHANNELS.cancelAll, {}), { ok: true, cancelledJobs: 0 });
  assert.deepEqual(await runtime.call(FLEET_CHANNELS.stats, {}), { ok: true, plans: 0, jobs: 0, activeJobs: 0, activeDials: 0 });
  assert.equal(built, 0);
});
