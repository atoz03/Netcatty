"use strict";

/**
 * Wires the fleet backend into the SSH bridge runtime.
 *
 * `sshBridge.registerHandlers` runs twice in the default layout:
 * - main process with a terminal worker manager: fleet IPC is forwarded to the
 *   worker, and the main-process controller reaches the worker through
 *   `getFleetBackend().call(...)`;
 * - terminal worker (or main when the worker is disabled): a local fleet
 *   service answers the same channels.
 */

const { createFleetService } = require("./fleetService.cjs");
const { createFleetFiles } = require("./fleetFiles.cjs");

const FLEET_CHANNELS = Object.freeze({
  prepare: "netcatty:fleet:prepare",
  exec: "netcatty:fleet:exec",
  job: "netcatty:fleet:job",
  files: "netcatty:fleet:files",
  cancelAll: "netcatty:fleet:cancel-all",
  invalidate: "netcatty:fleet:invalidate",
  stats: "netcatty:fleet:stats",
});

const CONTROL_CHANNELS = new Set([FLEET_CHANNELS.cancelAll, FLEET_CHANNELS.invalidate, FLEET_CHANNELS.stats]);

let activeBackend = null;

/** Only the fields the service reads; anything else from the renderer is dropped. */
function sanitizePreparePayload(payload) {
  const plans = Array.isArray(payload?.plans) ? payload.plans : [];
  return {
    plans: plans
      .filter((plan) => plan && typeof plan === "object" && typeof plan.hostId === "string")
      .map((plan) => ({
        hostId: plan.hostId,
        label: typeof plan.label === "string" ? plan.label : "",
        options: plan.options && typeof plan.options === "object" ? plan.options : null,
        ...(typeof plan.sudoPassword === "string" ? { sudoPassword: plan.sudoPassword } : {}),
      })),
  };
}

function createLocalFleetRuntime(options = {}) {
  let service = null;
  let files = null;

  function ensure() {
    if (service) return;
    const pool = require("../sshConnectionPool.cjs");
    const { openBoundedSshExecStream, terminateSshExecStream } = require("../boundedSshExec.cjs");
    const { openBoundedSftpChannel, closeSftpChannel } = require("../boundedSftpOpen.cjs");
    service = options.createService
      ? options.createService()
      : createFleetService({
        startConnection: options.startConnection,
        cancelConnection: options.cancelConnection,
        prepareOptions: options.prepareOptions,
        pool,
        hostKeyVerifier: require("../hostKeyVerifier.cjs"),
        keyboardInteractiveHandler: require("../keyboardInteractiveHandler.cjs"),
        passphraseHandler: require("../passphraseHandler.cjs"),
        fidoPromptHandler: require("../fidoPromptHandler.cjs"),
        openExecStream: openBoundedSshExecStream,
        terminateStream: terminateSshExecStream,
      });
    files = createFleetFiles({
      service,
      openSftp: openBoundedSftpChannel,
      closeSftp: closeSftpChannel,
      connectSudoSftp: options.connectSudoSftp
        || ((...args) => require("../sftpBridge.cjs").connectSudoSftp(...args)),
    });
  }

  async function call(channel, payload = {}) {
    if (CONTROL_CHANNELS.has(channel) && !service) {
      // Nothing was ever started: do not build a service just to cancel it.
      return channel === FLEET_CHANNELS.stats
        ? { ok: true, plans: 0, jobs: 0, activeJobs: 0, activeDials: 0 }
        : { ok: true, cancelledJobs: 0 };
    }
    ensure();
    switch (channel) {
      case FLEET_CHANNELS.prepare:
        return service.prepare(sanitizePreparePayload(payload));
      case FLEET_CHANNELS.exec:
        return service.exec(payload);
      case FLEET_CHANNELS.job:
        return service.job(payload);
      case FLEET_CHANNELS.files:
        return files.run(payload);
      case FLEET_CHANNELS.cancelAll: {
        const reason = typeof payload?.reason === "string" ? payload.reason : undefined;
        const filter = {
          ...(typeof payload?.owner === "string" ? { owner: payload.owner } : {}),
          ...(typeof payload?.notOwner === "string" ? { notOwner: payload.notOwner } : {}),
        };
        const jobs = service.cancelAll(reason, filter);
        const fileRequests = files.cancelAll(reason, filter);
        if (payload?.invalidate === true) service.invalidate(reason);
        return { ...jobs, ...fileRequests };
      }
      case FLEET_CHANNELS.invalidate:
        return service.invalidate(typeof payload?.reason === "string" ? payload.reason : undefined);
      case FLEET_CHANNELS.stats:
        return service.stats();
      default:
        return { ok: false, error: `Unknown fleet channel ${channel}` };
    }
  }

  return { kind: "local", call };
}

/**
 * @param {{ handle: Function }} ipcMain
 * @param {{
 *   terminalWorkerManager?: { request: Function, isRunning?: Function } | null,
 *   startConnection?: Function,
 *   cancelConnection?: Function,
 *   prepareOptions?: Function,
 *   connectSudoSftp?: Function,
 *   exposeAllChannels?: boolean,
 * }} options
 */
function registerFleetBridge(ipcMain, options = {}) {
  const terminalWorkerManager = options.terminalWorkerManager || null;
  if (terminalWorkerManager) {
    const isWorkerRunning = () => (typeof terminalWorkerManager.isRunning === "function"
      ? terminalWorkerManager.isRunning()
      : true);
    const forward = (channel, payload, webContentsId) => terminalWorkerManager.request(
      channel,
      payload,
      webContentsId === undefined ? {} : { webContentsId },
    );
    ipcMain.handle(FLEET_CHANNELS.prepare, (event, payload) => forward(
      FLEET_CHANNELS.prepare,
      sanitizePreparePayload(payload),
      event?.sender?.id,
    ));
    activeBackend = {
      kind: "worker",
      call(channel, payload = {}) {
        // A stopped worker owns no fleet state; do not spawn one to cancel nothing.
        if (CONTROL_CHANNELS.has(channel) && !isWorkerRunning()) {
          return Promise.resolve({ ok: true, cancelledJobs: 0, skipped: "worker-not-running" });
        }
        return forward(channel, payload);
      },
    };
    return activeBackend;
  }

  const runtime = createLocalFleetRuntime(options);
  // In the worker every channel arrives from main. When the Electron main process
  // serves fleet itself (worker disabled), renderers only need `prepare`; the
  // controller calls the runtime directly, so exec/job/files stay off real IPC.
  const exposeAllChannels = options.exposeAllChannels ?? process.type !== "browser";
  for (const channel of Object.values(FLEET_CHANNELS)) {
    if (!exposeAllChannels && channel !== FLEET_CHANNELS.prepare) continue;
    ipcMain.handle(channel, (_event, payload) => runtime.call(channel, payload));
  }
  activeBackend = runtime;
  return activeBackend;
}

function getFleetBackend() {
  return activeBackend;
}

/** Test hook. */
function _setFleetBackendForTests(backend) {
  activeBackend = backend;
}

module.exports = {
  FLEET_CHANNELS,
  _setFleetBackendForTests,
  createLocalFleetRuntime,
  getFleetBackend,
  registerFleetBridge,
  sanitizePreparePayload,
};
