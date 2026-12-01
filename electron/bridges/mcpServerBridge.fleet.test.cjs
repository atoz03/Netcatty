"use strict";

require("./cliDiscoveryTestIsolation.cjs").isolateCliDiscoveryFile();

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const { createNdjsonRpcClient } = require("../capabilities/rpcTransport.cjs");
const tempDirBridge = require("./tempDirBridge.cjs");
const bridge = require("./mcpServerBridge.cjs");
const privacy = require("../shared/aiPrivacyService.cjs");

const EXTERNAL = bridge.EXTERNAL_MCP_CHAT_SESSION_ID;
const IN_APP_CHAT = "chat-in-app";
const GATED_COMMAND = "fleet-gated-command";

async function setupBridge(t) {
  privacy.configure({ enabled: false });
  const dir = fs.mkdtempSync(`${tempDirBridge.getTempFilePath("fleet-bridge")}-`);
  const clients = [];
  const approvals = [];
  const vaultCalls = [];
  const gates = [];
  const workerExecs = [];
  let appLocked = false;
  t.after(() => {
    for (const client of clients) client.close();
    for (const release of gates.splice(0)) release();
    bridge.disconnectExternalMcpClients();
    bridge.setMainWindowGetter(() => null);
    bridge.setVaultAgentInvoker(null);
    bridge.setExternalMcpHooks(null);
    bridge.setPermissionGrants([]);
    bridge.setFleetPolicy({ externalPermissionMode: "inherit", externalFleetMode: false, cattyFleetMode: false });
    bridge.cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  bridge.init({
    sessions: new Map(),
    cliDiscoveryFilePath: path.join(dir, "discovery.json"),
    terminalWorkerManager: {
      request: async (_channel, payload) => {
        if (payload?.command === GATED_COMMAND) {
          workerExecs.push(payload.sessionId);
          await new Promise((resolve) => gates.push(resolve));
        }
        return { ok: true, stdout: "done", stderr: "", exitCode: 0 };
      },
    },
    ensureHiddenMainWindow: async () => ({ isDestroyed: () => false }),
    getAppLockController: () => ({ getRuntimeState: () => ({ locked: appLocked }) }),
  });
  bridge.setMainWindowGetter(() => ({
    isDestroyed: () => false,
    webContents: {
      id: 77,
      send(channel, payload) {
        if (channel === "netcatty:ai:mcp:approval-request") {
          approvals.push(payload);
          bridge.resolveApprovalFromRenderer(payload.approvalId, false);
        }
      },
    },
  }));
  bridge.setExternalMcpHooks({ isEnabled: () => true, recordActivity: () => {} });
  bridge.setPermissionMode("confirm");
  bridge.setCommandBlocklist([]);
  bridge.setVaultAgentInvoker(async (op, params) => {
    vaultCalls.push([op, params]);
    if (op === "fleet.hosts") return { ok: true, total: 1, eligible: 1, hosts: [{ hostId: "h1", label: "web-1" }] };
    return { ok: true };
  });
  const externalToken = bridge.issueExternalMcpAuthToken();
  const port = await bridge.getOrCreateHost();
  const sessions = [
    { sessionId: "ssh-a", hostId: "host-a", savedHostId: "host-a", label: "A", hostname: "a.local", protocol: "ssh", connected: true },
    { sessionId: "ssh-b", hostId: "host-b", savedHostId: "host-b", label: "B", hostname: "b.local", protocol: "ssh", connected: true },
  ];
  bridge.updateSessionMetadata(sessions, EXTERNAL);
  bridge.updateSessionMetadata(sessions, IN_APP_CHAT);
  const cattyToken = bridge.buildMcpServerConfig(port, [], IN_APP_CHAT).env
    .find((entry) => entry.name === "NETCATTY_MCP_TOKEN").value;

  async function connect({ catty = false } = {}) {
    const socket = net.createConnection({ port, host: "127.0.0.1" });
    await new Promise((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    const client = createNdjsonRpcClient({ socket });
    clients.push(client);
    assert.equal((await client.call("auth/verify", { token: catty ? cattyToken : externalToken })).ok, true);
    return client;
  }

  return {
    connect,
    approvals,
    vaultCalls,
    gates,
    workerExecs,
    setAppLocked(value) { appLocked = value; },
  };
}

async function waitFor(predicate, label) {
  for (let i = 0; i < 400; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test("External MCP permission override is scoped: external auto while the global mode stays confirm", async (t) => {
  const h = await setupBridge(t);
  const client = await h.connect();
  const exec = () => client.call("netcatty/exec", { sessionId: "ssh-a", chatSessionId: EXTERNAL, command: "date" });

  // inherit → global confirm → the renderer is asked (and denies).
  assert.equal((await exec()).ok, false);
  assert.equal(h.approvals.length, 1);

  bridge.setFleetPolicy({ externalPermissionMode: "auto" });
  assert.equal(bridge.getPermissionMode(), "confirm", "the global Safety mode is untouched");
  assert.equal(bridge.getEffectivePermissionMode(EXTERNAL), "auto");
  assert.equal(bridge.getEffectivePermissionMode(IN_APP_CHAT), "confirm");
  assert.equal((await exec()).ok, true);
  assert.equal(h.approvals.length, 1, "no approval prompt in external auto mode");

  bridge.setFleetPolicy({ externalPermissionMode: "inherit", externalFleetMode: true });
  assert.equal(bridge.getEffectivePermissionMode(EXTERNAL), "auto", "Fleet Mode means full-auto");
  assert.equal((await exec()).ok, true);
  assert.equal(h.approvals.length, 1);

  bridge.setFleetPolicy({ externalPermissionMode: "observer" });
  const observed = await exec();
  assert.equal(observed.ok, false);
  assert.match(observed.error, /observer/i, "explicit observer wins over Fleet Mode");
  assert.equal(h.approvals.length, 1);
});

test("Fleet Mode lifts the per-scope command lock for External MCP only", async (t) => {
  const h = await setupBridge(t);
  const client = await h.connect();
  bridge.setFleetPolicy({ externalPermissionMode: "auto", externalFleetMode: false });
  const run = (sessionId) => client.call("netcatty/exec", { sessionId, chatSessionId: EXTERNAL, command: GATED_COMMAND });

  const first = run("ssh-a");
  await waitFor(() => h.workerExecs.length === 1, "first exec");
  const blocked = await run("ssh-b");
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, "COMMAND_ALREADY_RUNNING");
  h.gates.shift()();
  assert.equal((await first).ok, true);

  bridge.setFleetPolicy({ externalFleetMode: true });
  const parallelA = run("ssh-a");
  const parallelB = run("ssh-b");
  await waitFor(() => h.workerExecs.length === 3, "both fleet-mode execs reach the worker");
  assert.deepEqual(h.workerExecs.slice(1).sort(), ["ssh-a", "ssh-b"]);
  h.gates.splice(0).forEach((release) => release());
  assert.equal((await parallelA).ok, true);
  assert.equal((await parallelB).ok, true);

  // In-app chats keep their single-command lock even with both Fleet Modes on.
  bridge.setFleetPolicy({ cattyFleetMode: true });
  bridge.setPermissionMode("auto");
  const catty = await h.connect({ catty: true });
  const runInApp = (sessionId) => catty.call("netcatty/exec", { sessionId, chatSessionId: IN_APP_CHAT, command: GATED_COMMAND });
  const inAppFirst = runInApp("ssh-a");
  await waitFor(() => h.workerExecs.length === 4, "in-app exec");
  const inAppBlocked = await runInApp("ssh-b");
  assert.equal(inAppBlocked.code, "COMMAND_ALREADY_RUNNING");
  h.gates.shift()();
  assert.equal((await inAppFirst).ok, true);
});

test("fleet RPCs need Fleet Mode for the caller's scope and respect App Lock", async (t) => {
  const h = await setupBridge(t);
  const client = await h.connect();
  bridge.setFleetPolicy({ externalFleetMode: false });
  const disabled = await client.call("netcatty/fleetHosts", { chatSessionId: EXTERNAL, all: true });
  assert.equal(disabled.code, "FLEET_MODE_DISABLED");
  assert.equal(h.vaultCalls.length, 0);

  bridge.setFleetPolicy({ externalFleetMode: true });
  const hosts = await client.call("netcatty/fleetHosts", { chatSessionId: EXTERNAL, all: true });
  assert.equal(hosts.ok, true);
  assert.deepEqual(h.vaultCalls[0], ["fleet.hosts", { selector: { all: true } }]);
  assert.equal(h.approvals.length, 0, "fleet tools never open approval dialogs");

  h.setAppLocked(true);
  const locked = await client.call("netcatty/fleetHosts", { chatSessionId: EXTERNAL, all: true });
  assert.equal(locked.code, "app_locked");

  const audit = bridge.getFleetAuditSnapshot({ limit: 5 });
  assert.equal(audit.ok, true);
  assert.equal(audit.entries[0].tool, "fleet_hosts");
  assert.equal(audit.entries[0].scope, "external");
});
