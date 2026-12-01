"use strict";

/**
 * Main-process glue between the MCP bridge and the fleet controller, so the
 * hooks in mcpServerBridge stay a few lines:
 * - lazily builds the controller (vault access, hidden window, App Lock);
 * - reacts to policy changes (turning a Fleet Mode off cancels that scope);
 * - App Lock engaging cancels fleet work and drops credential plans;
 * - exposes builtin RPC handlers keyed by capability id.
 */

const { fleetPolicy: defaultFleetPolicy } = require("./fleetPolicy.cjs");

/**
 * @param {{
 *   policy?: ReturnType<typeof import("./fleetPolicy.cjs").createFleetPolicyStore>,
 *   getGlobalPermissionMode: () => string,
 *   invokeVaultAgent: (op: string, params: object, options?: object) => Promise<any>,
 *   getMainWindow?: () => any,
 *   ensureHiddenMainWindow?: () => Promise<any>,
 *   getAppLockController?: () => any,
 *   getBackend?: () => any,
 *   createController?: (deps: object) => any,
 * }} deps
 */
function createFleetMainIntegration(deps = {}) {
  const policy = deps.policy || defaultFleetPolicy;
  let controller = null;
  let appLockUnsubscribe = null;
  let subscribedAppLockController = null;
  let lastLocked = false;

  function getAppLockController() {
    try {
      return typeof deps.getAppLockController === "function" ? deps.getAppLockController() : null;
    } catch {
      return null;
    }
  }

  function isAppLocked() {
    const lockController = getAppLockController();
    ensureAppLockSubscription(lockController);
    try {
      return lockController?.getRuntimeState?.()?.locked === true;
    } catch {
      return false;
    }
  }

  function ensureAppLockSubscription(lockController) {
    if (!lockController || lockController === subscribedAppLockController) return;
    if (typeof lockController.subscribe !== "function") return;
    try { appLockUnsubscribe?.(); } catch { /* ignore */ }
    subscribedAppLockController = lockController;
    appLockUnsubscribe = lockController.subscribe((state) => {
      const locked = state?.locked === true;
      if (locked && !lastLocked && controller) {
        void controller.cancelAll("Netcatty was locked (App Lock).", { invalidate: true });
      }
      lastLocked = locked;
    });
  }

  function getMainWindow() {
    try {
      if (typeof deps.getMainWindow === "function") return deps.getMainWindow();
      const win = require("../windowManager.cjs").getMainWindow?.();
      return win && !win.isDestroyed?.() ? win : null;
    } catch {
      return null;
    }
  }

  /** The vault lives in the main window renderer; create a hidden one when none exists. */
  async function ensureVaultRendererWindow() {
    const existing = getMainWindow();
    if (existing && !existing.isDestroyed?.()) return { ok: true, created: false };
    if (typeof deps.ensureHiddenMainWindow !== "function") {
      return { ok: false, error: "No Netcatty window is available for vault access." };
    }
    try {
      const win = await deps.ensureHiddenMainWindow();
      if (!win || win.isDestroyed?.()) {
        return { ok: false, error: "Could not open a Netcatty window for vault access." };
      }
      return { ok: true, created: true };
    } catch (error) {
      return { ok: false, error: `Could not open a Netcatty window for vault access: ${error?.message || error}` };
    }
  }

  function getController() {
    if (controller) return controller;
    const factory = deps.createController || require("./fleetController.cjs").createFleetController;
    controller = factory({
      policy,
      getBackend: deps.getBackend || (() => require("./registerFleetBridge.cjs").getFleetBackend()),
      invokeVaultAgent: (...args) => deps.invokeVaultAgent(...args),
      ensureVaultRendererWindow,
      isAppLocked,
      getGlobalPermissionMode: () => deps.getGlobalPermissionMode?.() || "confirm",
    });
    isAppLocked();
    return controller;
  }

  const unsubscribePolicy = policy.subscribe((next, previous) => {
    // Nothing to cancel before the controller ever ran.
    if (controller) controller.handlePolicyChange(next, previous);
  });

  return {
    getController,
    handlers: {
      "fleet.hosts": (params) => getController().hosts(params),
      "fleet.exec": (params) => getController().exec(params),
      "fleet.job": (params) => getController().job(params),
      "fleet.files": (params) => getController().files(params),
    },
    /** Kill switch: scope "external" | "catty" | undefined (everything). */
    cancelAll(reason, options = {}) {
      if (!controller) return Promise.resolve({ ok: true, cancelledJobs: 0 });
      return controller.cancelAll(reason, options);
    },
    getAuditSnapshot(options = {}) {
      return controller
        ? controller.getAuditSnapshot(options)
        : { ok: true, totalOperations: 0, entries: [] };
    },
    dispose() {
      unsubscribePolicy();
      try { appLockUnsubscribe?.(); } catch { /* ignore */ }
      appLockUnsubscribe = null;
      subscribedAppLockController = null;
    },
  };
}

module.exports = { createFleetMainIntegration };
