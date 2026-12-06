import { installBrowserLockFixture } from "../testSupport/browserLockFixture";
import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import type { Host } from "../../domain/models";
import type {
  CloudProvider,
  ConvergentPayloadApplier,
  RemotePayloadApplier,
  SyncApplyContext,
  SyncPayload,
  SyncResult,
} from "../../domain/sync";

installBrowserLockFixture();

const store = new Map<string, string>();
const storage = {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => {
    store.set(key, value);
  },
  removeItem: (key: string) => {
    store.delete(key);
  },
};
const events = new EventTarget();
for (const key of ["addEventListener", "removeEventListener", "dispatchEvent"] as const) {
  Object.defineProperty(globalThis, key, {
    configurable: true,
    value: events[key].bind(events),
  });
}
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
Object.defineProperty(globalThis, "window", {
  configurable: true,
  value: Object.assign(events, { localStorage: storage, CustomEvent, setInterval, clearInterval }),
});
Object.defineProperty(globalThis, "document", {
  configurable: true,
  value: Object.assign(new EventTarget(), { visibilityState: "hidden" }),
});
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { useAutoSync } = await import("./useAutoSync");
const { getCloudSyncManager } = await import("../../infrastructure/services/CloudSyncManager");
const { STORAGE_KEY_CONVERGENT_SYNC_CONFIG } = await import("../../infrastructure/config/storageKeys");

function host(label: string): Host {
  return { id: "host-1", label, hostname: "example.com", port: 22, username: "root", tags: [], os: "linux" } as Host;
}

type SyncAllProviders = ReturnType<typeof getCloudSyncManager>["syncAllProviders"];

function installManagerStubs(syncAllProviders: SyncAllProviders, pendingLocalSync: boolean) {
  const manager = getCloudSyncManager();
  const snapshot = {
    ...manager.getState(),
    securityState: "UNLOCKED" as const,
    syncState: "IDLE" as const,
    // Off: no debounced or startup-triggered auto sync races the manual run.
    autoSyncEnabled: false,
    pendingLocalSync,
    providers: {
      ...manager.getState().providers,
      webdav: { provider: "webdav" as const, status: "connected" as const },
    },
  };
  const originals = {
    getState: manager.getState,
    syncAllProviders: manager.syncAllProviders,
    loadSyncBase: manager.loadSyncBase,
    inspectProviderRemote: manager.inspectProviderRemote,
    setPendingLocalSync: manager.setPendingLocalSync,
    setAvailablePluginSyncProviders: manager.setAvailablePluginSyncProviders,
  };
  const pending: boolean[] = [];
  manager.getState = () => snapshot;
  manager.loadSyncBase = async () => null;
  manager.inspectProviderRemote = async () => ({ remoteFile: null, payload: null, remoteChanged: false });
  manager.syncAllProviders = syncAllProviders;
  manager.setPendingLocalSync = (value: boolean) => {
    pending.push(value);
  };
  manager.setAvailablePluginSyncProviders = () => {};
  return { pending, restore: () => Object.assign(manager, originals) };
}

function renderProbe(
  hosts: Host[],
  appliers: { onApplyPayload: RemotePayloadApplier; onApplyConvergentPayload: ConvergentPayloadApplier },
) {
  let api: ReturnType<typeof useAutoSync> | undefined;
  const Probe = ({ hostList }: { hostList: Host[] }) => {
    api = useAutoSync({ hosts: hostList, keys: [], snippets: [], customGroups: [], startupReady: true, ...appliers });
    return null;
  };
  let renderer: ReactTestRenderer | undefined;
  return {
    mount: async () => {
      await act(async () => {
        renderer = create(React.createElement(Probe, { hostList: hosts }));
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 300));
      });
    },
    update: async (next: Host[]) => {
      await act(async () => {
        renderer!.update(React.createElement(Probe, { hostList: next }));
      });
    },
    api: () => api!,
    unmount: async () => {
      await act(async () => {
        renderer?.unmount();
      });
    },
  };
}

test("main-window convergent applies get a live reader that sees edits made after the cycle started", async () => {
  store.clear();
  store.set(STORAGE_KEY_CONVERGENT_SYNC_CONFIG, JSON.stringify({ enabled: true, initialized: true }));
  const contexts: Array<SyncApplyContext | undefined> = [];
  const captured: SyncPayload[] = [];
  const stubs = installManagerStubs(async (payload, opts) => {
    captured.push(payload!);
    // The convergent runtime only knows the payload this cycle captured.
    await opts?.applyConvergentPayload?.(payload!, async () => {}, { capturedPayload: payload });
    return new Map<CloudProvider, SyncResult>([
      ["webdav", { provider: "webdav", success: true, action: "merge", mergedPayloadApplied: true }],
    ]);
  }, false);
  const probe = renderProbe([host("before")], {
    onApplyPayload: async () => undefined,
    onApplyConvergentPayload: async (_payload, commitReplica, context) => {
      contexts.push(context);
      await commitReplica();
      return undefined;
    },
  });
  try {
    await probe.mount();
    await act(async () => {
      assert.equal(await probe.api().syncNow({ trigger: "manual" }), true);
    });
    assert.equal(contexts.length, 1);
    const context = contexts[0]!;
    assert.equal(context.capturedPayload, captured[0], "the runtime context is passed through");
    assert.equal(typeof context.readLiveLocalPayload, "function", "the applier can see the live vault");

    // An edit that lands after the cycle captured its payload must be visible
    // to the same reader, not the builder of the render that started the cycle.
    await probe.update([host("edited-mid-cycle")]);
    const live = await context.readLiveLocalPayload!();
    assert.deepEqual(live.hosts?.map((entry) => entry.label), ["edited-mid-cycle"]);
    assert.deepEqual(captured[0]!.hosts?.map((entry) => entry.label), ["before"]);
  } finally {
    await probe.unmount();
    stubs.restore();
    store.clear();
  }
});

test("a successful legacy sync clears the pending flag unless its apply had to keep newer local edits", async () => {
  for (const rebased of [false, true]) {
    store.clear();
    const merged = { hosts: [host("merged")], keys: [], snippets: [], customGroups: [], syncedAt: 1 } as SyncPayload;
    const stubs = installManagerStubs(async () => new Map<CloudProvider, SyncResult>([
      ["webdav", rebased
        ? { provider: "webdav", success: true, action: "merge", mergedPayload: merged }
        : { provider: "webdav", success: true, action: "upload" }],
    ]), true);
    const probe = renderProbe([host("local")], {
      // A rebased apply reports the payload it actually wrote.
      onApplyPayload: async (payload) => (rebased ? { ...payload, hosts: [host("local-edit")] } : undefined),
      onApplyConvergentPayload: async () => undefined,
    });
    try {
      await probe.mount();
      const before = stubs.pending.length;
      await act(async () => {
        assert.equal(await probe.api().syncNow({ trigger: "manual" }), true);
      });
      const duringSync = stubs.pending.slice(before);
      assert.deepEqual(
        duringSync,
        [rebased],
        rebased
          ? "edits folded over the merged payload still need an upload"
          : "a flag raised before the upload must not outlive it",
      );
    } finally {
      await probe.unmount();
      stubs.restore();
    }
  }
});
