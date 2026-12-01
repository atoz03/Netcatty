"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const { createFleetMainIntegration } = require("./fleetMainIntegration.cjs");
const { createFleetPolicyStore } = require("./fleetPolicy.cjs");

function createLockController(initial = false) {
  let state = { locked: initial };
  const listeners = new Set();
  return {
    getRuntimeState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set(locked) {
      state = { locked };
      for (const listener of listeners) listener(state);
    },
    get listenerCount() {
      return listeners.size;
    },
  };
}

function createIntegration(overrides = {}) {
  const policy = overrides.policy || createFleetPolicyStore({ externalFleetMode: true });
  const created = [];
  const lock = overrides.lock || createLockController(false);
  const integration = createFleetMainIntegration({
    policy,
    getGlobalPermissionMode: () => "confirm",
    invokeVaultAgent: async () => ({ ok: true }),
    getMainWindow: overrides.getMainWindow || (() => null),
    ensureHiddenMainWindow: overrides.ensureHiddenMainWindow,
    getAppLockController: () => lock,
    getBackend: () => null,
    createController: (deps) => {
      const controller = {
        deps,
        cancels: [],
        policyChanges: [],
        hosts: async (params) => ({ ok: true, via: "hosts", params }),
        exec: async () => ({ ok: true, via: "exec" }),
        job: async () => ({ ok: true, via: "job" }),
        files: async () => ({ ok: true, via: "files" }),
        cancelAll: async (reason, options) => {
          controller.cancels.push([reason, options]);
          return { ok: true, cancelledJobs: 1 };
        },
        handlePolicyChange: (next, previous) => controller.policyChanges.push([previous.externalFleetMode, next.externalFleetMode]),
        getAuditSnapshot: () => ({ ok: true, totalOperations: 7, entries: [] }),
      };
      created.push(controller);
      return controller;
    },
  });
  return { integration, policy, created, lock };
}

test("handlers lazily build one controller and route by capability id", async () => {
  const { integration, created } = createIntegration();
  assert.equal(created.length, 0);
  assert.deepEqual(Object.keys(integration.handlers).sort(), ["fleet.exec", "fleet.files", "fleet.hosts", "fleet.job"]);
  assert.equal((await integration.handlers["fleet.hosts"]({ all: true })).via, "hosts");
  assert.equal((await integration.handlers["fleet.exec"]({})).via, "exec");
  assert.equal((await integration.handlers["fleet.job"]({})).via, "job");
  assert.equal((await integration.handlers["fleet.files"]({})).via, "files");
  assert.equal(created.length, 1);
  assert.equal(integration.getAuditSnapshot().totalOperations, 7);
});

test("before the controller exists, kill switch and audit are cheap no-ops", async () => {
  const { integration, created } = createIntegration();
  assert.deepEqual(await integration.cancelAll("x"), { ok: true, cancelledJobs: 0 });
  assert.deepEqual(integration.getAuditSnapshot(), { ok: true, totalOperations: 0, entries: [] });
  assert.equal(created.length, 0);
});

test("App Lock state is read live and locking cancels fleet work and drops plans", async () => {
  const { integration, created, lock } = createIntegration();
  const controller = integration.getController();
  assert.equal(controller.deps.isAppLocked(), false);
  assert.equal(lock.listenerCount, 1, "subscribed once");
  lock.set(true);
  assert.equal(controller.deps.isAppLocked(), true);
  assert.deepEqual(created[0].cancels, [["Netcatty was locked (App Lock).", { invalidate: true }]]);
  lock.set(true);
  assert.equal(created[0].cancels.length, 1, "only the lock transition cancels");
  lock.set(false);
  lock.set(true);
  assert.equal(created[0].cancels.length, 2);
  integration.dispose();
  assert.equal(lock.listenerCount, 0);
});

test("policy changes reach the controller only after it exists", () => {
  const { integration, policy, created } = createIntegration();
  policy.update({ externalFleetMode: false });
  integration.getController();
  policy.update({ externalFleetMode: true });
  assert.deepEqual(created[0].policyChanges, [[false, true]]);
  integration.dispose();
  policy.update({ externalFleetMode: false });
  assert.equal(created[0].policyChanges.length, 1, "dispose unsubscribes");
});

test("vault window: reuse the main window, else open a hidden one, else fail clearly", async () => {
  const withWindow = createIntegration({ getMainWindow: () => ({ isDestroyed: () => false }) });
  assert.deepEqual(await withWindow.integration.getController().deps.ensureVaultRendererWindow(), { ok: true, created: false });

  let opened = 0;
  const hidden = createIntegration({
    ensureHiddenMainWindow: async () => {
      opened += 1;
      return { isDestroyed: () => false };
    },
  });
  assert.deepEqual(await hidden.integration.getController().deps.ensureVaultRendererWindow(), { ok: true, created: true });
  assert.equal(opened, 1);

  const none = createIntegration();
  assert.equal((await none.integration.getController().deps.ensureVaultRendererWindow()).ok, false);

  const broken = createIntegration({ ensureHiddenMainWindow: async () => { throw new Error("boom"); } });
  const failure = await broken.integration.getController().deps.ensureVaultRendererWindow();
  assert.equal(failure.ok, false);
  assert.match(failure.error, /boom/);
});
