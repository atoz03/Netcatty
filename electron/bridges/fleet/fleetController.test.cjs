"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const { AUDIT_LIMIT, createFleetController, pickSelector, toStringList } = require("./fleetController.cjs");
const { EXTERNAL_MCP_CHAT_SESSION_ID, createFleetPolicyStore } = require("./fleetPolicy.cjs");
const { FLEET_CHANNELS } = require("./registerFleetBridge.cjs");

const EXTERNAL = EXTERNAL_MCP_CHAT_SESSION_ID;
const CHAT = "chat-1";

function createHarness(options = {}) {
  const policy = options.policy || createFleetPolicyStore({ externalFleetMode: true, cattyFleetMode: true });
  const vaultCalls = [];
  const backendCalls = [];
  let clock = options.clock ?? 1_000_000;
  const vaultResponses = options.vaultResponses || {};
  const backend = options.backend === null ? null : {
    async call(channel, payload) {
      backendCalls.push([channel, payload]);
      if (options.onBackend) return options.onBackend(channel, payload);
      if (channel === FLEET_CHANNELS.exec) {
        return { ok: true, jobId: "fj-1", state: "completed", completed: true, summary: { total: payload.hostIds.length, ok: payload.hostIds.length }, groups: [] };
      }
      if (channel === FLEET_CHANNELS.cancelAll) return { ok: true, cancelledJobs: 2, cancelledRequests: 0 };
      return { ok: true, echo: channel };
    },
  };
  const sleeps = [];
  const controller = createFleetController({
    policy,
    getBackend: () => backend,
    invokeVaultAgent: async (op, params, invokeOptions) => {
      vaultCalls.push([op, params, invokeOptions]);
      const response = vaultResponses[op];
      if (typeof response === "function") return response(params, vaultCalls.length);
      if (response) return response;
      if (op === "fleet.prepare") {
        return {
          ok: true,
          hosts: [
            { hostId: "h1", label: "web-1", hostname: "10.0.0.1", password: "must-not-leak" },
            { hostId: "h2", label: "web-2", hostname: "10.0.0.2" },
          ],
          skipped: [{ hostId: "t1", label: "telnet", status: "unsupported", error: "Telnet host." }],
        };
      }
      if (op === "fleet.hosts") return { ok: true, total: 2, eligible: 2, hosts: [] };
      return { ok: true };
    },
    ensureVaultRendererWindow: options.ensureVaultRendererWindow,
    isAppLocked: options.isAppLocked,
    getGlobalPermissionMode: options.getGlobalPermissionMode,
    now: () => clock,
    sleep: async (ms) => { sleeps.push(ms); },
  });
  return {
    controller,
    policy,
    vaultCalls,
    backendCalls,
    sleeps,
    advance(ms) { clock += ms; },
  };
}

test("selector parsing accepts native arrays, JSON strings and comma lists", () => {
  assert.deepEqual(toStringList(["a", " b ", "", 3]), ["a", "b"]);
  assert.deepEqual(toStringList("[\"x\",\"y\"]"), ["x", "y"]);
  assert.deepEqual(toStringList("x, y ,z"), ["x", "y", "z"]);
  assert.deepEqual(toStringList("[broken"), ["[broken"]);
  assert.deepEqual(pickSelector({ hosts: "web-1,web-2", group: " prod ", tags: ["db"], all: "true", exclude: "[\"web-2\"]", query: "" }), {
    hosts: ["web-1", "web-2"],
    group: "prod",
    tags: ["db"],
    all: true,
    exclude: ["web-2"],
  });
});

test("fleet RPCs are refused while Fleet Mode is off for the caller's scope", async () => {
  const h = createHarness({ policy: createFleetPolicyStore({ externalFleetMode: false, cattyFleetMode: true }) });
  const external = await h.controller.exec({ chatSessionId: EXTERNAL, command: "uptime", all: true });
  assert.equal(external.code, "FLEET_MODE_DISABLED");
  assert.match(external.error, /External MCP/);
  const chat = await h.controller.hosts({ chatSessionId: CHAT });
  assert.equal(chat.ok, true, "Catty scope is independent");
  h.policy.update({ cattyFleetMode: false });
  const catty = await h.controller.files({ chatSessionId: CHAT, action: "ls", path: "/", all: true });
  assert.equal(catty.code, "FLEET_MODE_DISABLED");
  assert.match(catty.error, /Catty Fleet Mode/);
  assert.equal((await h.controller.job({ chatSessionId: "", action: "list" })).code, "FLEET_MODE_DISABLED");
  assert.equal(h.backendCalls.length, 0);
});

test("App Lock refuses fleet work, including after a fresh window opens", async () => {
  let locked = true;
  const h = createHarness({ isAppLocked: () => locked });
  assert.equal((await h.controller.exec({ chatSessionId: EXTERNAL, command: "id", all: true })).code, "app_locked");
  locked = false;
  let created = false;
  const h2 = createHarness({
    isAppLocked: () => created,
    ensureVaultRendererWindow: async () => { created = true; return { ok: true, created: true }; },
  });
  const result = await h2.controller.exec({ chatSessionId: EXTERNAL, command: "id", all: true });
  assert.equal(result.code, "app_locked");
  assert.equal(h2.vaultCalls.length, 0);
});

test("blocked commands never reach the vault or the backend and are audited", async () => {
  const h = createHarness();
  const result = await h.controller.exec({ chatSessionId: EXTERNAL, command: "mkfs.ext4 /dev/sdb", all: true });
  assert.equal(result.code, "COMMAND_BLOCKED");
  assert.match(result.error, /mkfs/);
  assert.equal(h.vaultCalls.length, 0);
  assert.equal(h.backendCalls.length, 0);
  const audit = h.controller.getAuditSnapshot();
  assert.equal(audit.entries[0].outcome, "blocked");
  assert.equal(audit.entries[0].scope, "external");
  const allowed = await h.controller.exec({ chatSessionId: EXTERNAL, command: "rm -rf /tmp/build && reboot", all: true });
  assert.equal(allowed.ok, true, "normal ops commands are not blocked in Fleet mode");
});

test("exec resolves targets through the vault and forwards only host ids to the backend", async () => {
  const h = createHarness();
  const result = await h.controller.exec({
    chatSessionId: EXTERNAL,
    hosts: ["web-1", "web-2"],
    command: "systemctl restart nginx",
    sudo: "true",
    stdin: "y\n",
    timeoutSec: "120",
    concurrency: 8,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(h.vaultCalls[0].slice(0, 2), ["fleet.prepare", { selector: { hosts: ["web-1", "web-2"] }, purpose: "exec", sudo: true }]);
  const [channel, payload] = h.backendCalls[0];
  assert.equal(channel, FLEET_CHANNELS.exec);
  assert.deepEqual(payload.hostIds, ["h1", "h2"]);
  assert.deepEqual(payload.skipped, [{ hostId: "t1", label: "telnet", hostname: "", status: "unsupported", error: "Telnet host." }]);
  assert.equal(payload.owner, EXTERNAL);
  assert.equal(payload.sudo, true);
  assert.equal(payload.stdin, "y\n");
  assert.equal(payload.timeoutSec, 120);
  assert.equal(payload.concurrency, 8);
  assert.equal(JSON.stringify(h.backendCalls).includes("must-not-leak"), false);
  const [entry] = h.controller.getAuditSnapshot().entries;
  assert.equal(entry.tool, "fleet_exec");
  assert.equal(entry.hostCount, 3);
  assert.equal(entry.sudo, true);
  assert.equal(JSON.stringify(entry).includes("y\\n"), false, "stdin is not audited");
});

test("the exec wait budget includes target preparation time", async () => {
  const cases = [
    [undefined, 10_000, 30],
    [100, 10_000, 90],
    [500, 2_000, 98],
    [5, 9_000, 0],
    [-3, 0, 0],
  ];
  for (const [waitSec, prepareMs, expected] of cases) {
    let harness = null;
    harness = createHarness({
      vaultResponses: {
        "fleet.prepare": () => {
          harness.advance(prepareMs);
          return { ok: true, hosts: [{ hostId: "h1" }], skipped: [] };
        },
      },
    });
    await harness.controller.exec({ chatSessionId: CHAT, command: "true", all: true, waitSec });
    assert.equal(harness.backendCalls[0][1].waitSec, expected, `waitSec=${waitSec} prepare=${prepareMs}ms`);
  }
});

test("selector and vault failures are returned without calling the backend", async () => {
  const h = createHarness({
    vaultResponses: {
      "fleet.prepare": { ok: false, code: "AMBIGUOUS_HOST", error: "web matches 2 hosts", candidates: ["web-1", "web-2"] },
    },
  });
  assert.equal((await h.controller.exec({ chatSessionId: CHAT, command: "true" })).code, "NO_SELECTOR");
  const ambiguous = await h.controller.exec({ chatSessionId: CHAT, command: "true", hosts: "web" });
  assert.deepEqual(ambiguous, { ok: false, code: "AMBIGUOUS_HOST", error: "web matches 2 hosts", candidates: ["web-1", "web-2"] });
  const empty = createHarness({ vaultResponses: { "fleet.prepare": { ok: true, hosts: [], skipped: [] } } });
  assert.equal((await empty.controller.exec({ chatSessionId: CHAT, command: "true", all: true })).code, "NO_TARGETS");
  const noWindow = createHarness({ ensureVaultRendererWindow: async () => ({ ok: false, error: "no window" }) });
  assert.deepEqual(await noWindow.controller.exec({ chatSessionId: CHAT, command: "true", all: true }), { ok: false, code: "NO_WINDOW", error: "no window" });
  const noBackend = createHarness({ backend: null });
  assert.equal((await noBackend.controller.exec({ chatSessionId: CHAT, command: "true", all: true })).code, "FLEET_UNAVAILABLE");
  assert.equal(h.backendCalls.length + empty.backendCalls.length + noWindow.backendCalls.length, 0);
});

test("a freshly created hidden window gets one retry while the vault loads", async () => {
  const h = createHarness({
    ensureVaultRendererWindow: async () => ({ ok: true, created: true }),
    vaultResponses: {
      "fleet.hosts": (_params, callIndex) => (callIndex === 1
        ? { ok: true, total: 0, eligible: 0, hosts: [] }
        : { ok: true, total: 1, eligible: 1, hosts: [{ hostId: "h1" }] }),
    },
  });
  const result = await h.controller.hosts({ chatSessionId: CHAT, all: true, limit: "50" });
  assert.equal(result.total, 1);
  assert.equal(h.vaultCalls.length, 2);
  assert.equal(h.sleeps.length, 1);
  assert.deepEqual(h.vaultCalls[0][1], { selector: { all: true }, limit: 50 });
});

test("host keys trusted on first use are persisted via the vault and summarized", async () => {
  const keys = Array.from({ length: 22 }, (_, i) => ({ hostname: `h${i}`, port: 22, keyType: "ssh-ed25519", fingerprint: `SHA256:${i}` }));
  const h = createHarness({
    onBackend: () => ({ ok: true, state: "completed", recordedHostKeys: keys, groups: [] }),
  });
  const result = await h.controller.exec({ chatSessionId: CHAT, command: "true", all: true });
  assert.equal(result.recordedHostKeys, undefined);
  assert.equal(result.trustedOnFirstUse.length, 20);
  assert.equal(result.trustedOnFirstUseMore, 2);
  const record = h.vaultCalls.find(([op]) => op === "fleet.recordHostKeys");
  assert.equal(record[1].hostKeys.length, 22);
});

test("files: observer blocks writes only, and host metadata excludes secrets", async () => {
  const policy = createFleetPolicyStore({ externalFleetMode: true, externalPermissionMode: "observer" });
  const h = createHarness({ policy });
  const write = await h.controller.files({ chatSessionId: EXTERNAL, action: "write", path: "/etc/motd", content: "x", all: true });
  assert.equal(write.code, "OBSERVER_MODE");
  const read = await h.controller.files({ chatSessionId: EXTERNAL, action: "read", path: "/etc/motd", hosts: "web-1", mode: "0644", maxBytes: "10" });
  assert.equal(read.ok, true);
  const [channel, payload] = h.backendCalls[0];
  assert.equal(channel, FLEET_CHANNELS.files);
  assert.deepEqual(payload.hostMeta, [
    { hostId: "h1", label: "web-1", hostname: "10.0.0.1" },
    { hostId: "h2", label: "web-2", hostname: "10.0.0.2" },
  ]);
  assert.equal(payload.mode, "0644");
  assert.equal(payload.maxBytes, 10);
  assert.equal(JSON.stringify(payload).includes("must-not-leak"), false);
  assert.equal((await h.controller.files({ chatSessionId: EXTERNAL, action: "chmod", path: "/", all: true })).code, "INVALID_ARGUMENT");

  const cattyObserver = createHarness({ getGlobalPermissionMode: () => "observer" });
  assert.equal(
    (await cattyObserver.controller.files({ chatSessionId: CHAT, action: "write", path: "/x", content: "y", all: true })).code,
    "OBSERVER_MODE",
  );
});

test("job actions validate input, forward the owner and audit stops", async () => {
  const h = createHarness();
  assert.equal((await h.controller.job({ chatSessionId: CHAT, action: "kill" })).code, "INVALID_ARGUMENT");
  assert.equal((await h.controller.job({ chatSessionId: CHAT, action: "poll" })).code, "INVALID_ARGUMENT");
  await h.controller.job({ chatSessionId: CHAT, action: "list" });
  await h.controller.job({ chatSessionId: CHAT, action: "stop", jobId: " fj-9 ", waitSec: "5" });
  assert.deepEqual(h.backendCalls.map(([channel, payload]) => [channel, payload.owner, payload.action, payload.jobId]), [
    [FLEET_CHANNELS.job, CHAT, "list", ""],
    [FLEET_CHANNELS.job, CHAT, "stop", "fj-9"],
  ]);
  assert.equal(h.controller.getAuditSnapshot().entries[0].outcome, "stopped");
});

test("kill switch cancels by scope and policy changes cancel the disabled scope", async () => {
  const h = createHarness();
  const result = await h.controller.cancelAll("External MCP was disabled.", { scope: "external", invalidate: true });
  assert.deepEqual(result, { ok: true, cancelledJobs: 2, cancelledRequests: 0 });
  assert.deepEqual(h.backendCalls[0], [FLEET_CHANNELS.cancelAll, { reason: "External MCP was disabled.", invalidate: true, owner: EXTERNAL }]);
  await h.controller.cancelAll("catty", { scope: "catty" });
  assert.deepEqual(h.backendCalls[1][1], { reason: "catty", invalidate: false, notOwner: EXTERNAL });
  await h.controller.cancelAll("all");
  assert.deepEqual(h.backendCalls[2][1], { reason: "all", invalidate: false });
  assert.equal(h.controller.getAuditSnapshot().entries[0].tool, "kill_switch");

  h.controller.handlePolicyChange({ externalFleetMode: false, cattyFleetMode: true }, { externalFleetMode: true, cattyFleetMode: true });
  h.controller.handlePolicyChange({ externalFleetMode: false, cattyFleetMode: false }, { externalFleetMode: false, cattyFleetMode: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.backendCalls.slice(3).map(([, payload]) => [payload.owner ?? null, payload.notOwner ?? null, payload.invalidate]), [
    [EXTERNAL, null, true],
    [null, EXTERNAL, true],
  ]);
});

test("stopping one chat cancels only that owner's fleet work and keeps the shared credential plans", async () => {
  const h = createHarness();
  await h.controller.cancelAll("The agent run was stopped.", { owner: CHAT });
  assert.deepEqual(h.backendCalls[0], [FLEET_CHANNELS.cancelAll, { reason: "The agent run was stopped.", invalidate: false, owner: CHAT }]);
  assert.equal(h.controller.getAuditSnapshot().entries[0].scope, "catty");
  await h.controller.cancelAll("External MCP stop", { owner: EXTERNAL });
  assert.equal(h.controller.getAuditSnapshot().entries[0].scope, "external");
  // An owner is never widened to a scope or to everything, even when empty.
  await h.controller.cancelAll("empty", { owner: "", scope: "catty" });
  assert.deepEqual(h.backendCalls[2][1], { reason: "empty", invalidate: false, owner: "" });
});

test("the audit ring keeps the newest entries first and is bounded", async () => {
  const h = createHarness();
  for (let i = 0; i < AUDIT_LIMIT + 5; i += 1) {
    await h.controller.exec({ chatSessionId: CHAT, command: `mkfs ${i}`, all: true });
  }
  const snapshot = h.controller.getAuditSnapshot({ limit: 10 });
  assert.equal(snapshot.totalOperations, AUDIT_LIMIT + 5);
  assert.equal(snapshot.entries.length, 10);
  assert.equal(snapshot.entries[0].command, `mkfs ${AUDIT_LIMIT + 4}`);
  assert.equal(h.controller.getAuditSnapshot({ limit: 10_000 }).entries.length, AUDIT_LIMIT);
  const longCommand = createHarness();
  await longCommand.controller.exec({ chatSessionId: CHAT, command: `mkfs ${"a".repeat(500)}`, all: true });
  assert.equal(longCommand.controller.getAuditSnapshot().entries[0].command.length, 200);
});
