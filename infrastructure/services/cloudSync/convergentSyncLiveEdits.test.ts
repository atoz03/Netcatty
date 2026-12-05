import test from 'node:test';
import assert from 'node:assert/strict';

import type {
  CloudProvider,
  ConvergentProviderBaselineV2,
  ConvergentSyncStateV2,
  SyncApplyContext,
  SyncAppliedPayload,
  SyncPayload,
  SyncedFile,
} from '../../../domain/sync.ts';
import {
  applyLegacySyncPayload,
  createConvergentSyncStateFromPayload,
  materializeConvergentSyncState,
  materializeSyncPayloadFromConvergentState,
  rebaseSyncPayloadOverLiveLocalEdits,
  withConvergentSyncEnvelope,
} from '../../../domain/convergentSync/index.ts';
import { EncryptionService } from '../EncryptionService.ts';
import type { CloudAdapter } from '../adapters/index.ts';
import { syncConvergentProvidersUnlockedImpl } from './convergentSyncRuntimeMethods.ts';

const NOW = 1_700_000_000_000;

function host(id: string, label: string) {
  return {
    id,
    label,
    hostname: `${id}.example.com`,
    port: 22,
    username: 'root',
    tags: [],
    os: 'linux' as const,
  };
}

function payload(label: string, extraHosts: Array<{ id: string; label: string }> = []): SyncPayload {
  return {
    hosts: [host('host-1', label), ...extraHosts.map((entry) => host(entry.id, entry.label))],
    keys: [],
    identities: [],
    proxyProfiles: [],
    snippets: [],
    customGroups: [],
    snippetPackages: [],
    notes: [],
    noteGroups: [],
    portForwardingRules: [],
    groupConfigs: [],
    syncedAt: NOW,
  };
}

function hostLabels(value: SyncPayload | null | undefined): string[] {
  return (value?.hosts ?? []).map((entry) => `${entry.id}:${entry.label}`);
}

interface MemoryAdapter extends CloudAdapter {
  uploads: number;
  remote: SyncedFile | null;
  failUpload?: boolean;
}

function adapter(initial: SyncedFile | null): MemoryAdapter {
  const result: MemoryAdapter = {
    isAuthenticated: true,
    accountInfo: null,
    resourceId: null,
    uploads: 0,
    remote: initial,
    signOut: () => {},
    initializeSync: async () => null,
    upload: async (file) => {
      if (result.failUpload) throw new Error('provider upload unavailable');
      result.uploads += 1;
      result.remote = file;
      return `resource-${result.uploads}`;
    },
    download: async () => result.remote,
    deleteSync: async () => {},
    getTokens: () => null,
  };
  return result;
}

function manager(
  replica: ConvergentSyncStateV2,
  adapters: Partial<Record<CloudProvider, MemoryAdapter>>,
  baselines: Partial<Record<CloudProvider, ConvergentProviderBaselineV2>> = {},
) {
  let currentReplica = replica;
  const providerConnections = Object.fromEntries(
    (['github', 'google', 'onedrive', 'webdav', 's3'] as CloudProvider[]).map((provider) => [
      provider,
      adapters[provider]
        ? { provider, status: 'connected' as const }
        : { provider, status: 'disconnected' as const },
    ]),
  ) as Record<CloudProvider, { provider: CloudProvider; status: 'connected' | 'disconnected' }>;
  return {
    masterPassword: 'pw',
    state: {
      securityState: 'UNLOCKED',
      syncState: 'IDLE',
      providers: providerConnections,
      deviceId: 'local-device',
      deviceName: 'Local device',
      syncStrategy: 'smartMerge',
      localVersion: 0,
      localUpdatedAt: 0,
      remoteVersion: 0,
      remoteUpdatedAt: 0,
      currentConflict: null,
      lastError: null,
      pendingLocalSync: false,
      convergentConflicts: materializeConvergentSyncState(replica).conflicts,
      syncHistory: [],
      lastShrinkFinding: undefined,
    },
    getConnectedAdapter: async (provider: CloudProvider) => adapters[provider],
    loadConvergentReplica: async () => ({ schemaVersion: 2 as const, state: currentReplica, updatedAt: NOW }),
    saveConvergentReplica: async (record: { state: ConvergentSyncStateV2 }) => {
      currentReplica = record.state;
    },
    loadConvergentProviderBaseline: async (provider: CloudProvider) => baselines[provider] ?? null,
    saveConvergentProviderBaseline: async (baseline: ConvergentProviderBaselineV2) => {
      baselines[baseline.provider] = baseline;
    },
    commitRemoteInspection: async () => {},
    completeConvergentSyncDowngrade: () => {},
    updateProviderStatus() {},
    emit: () => {},
    notifyStateChange: () => {},
    addSyncHistoryEntry: () => {},
    saveProviderConnection: async () => {},
    saveSyncConfig: () => {},
    exitBlockedState: () => {},
    get replica() {
      return currentReplica;
    },
  };
}

function installEncryptionDouble() {
  const originalEncrypt = EncryptionService.encryptPayload;
  const originalDecrypt = EncryptionService.decryptPayload;
  const payloads = new Map<string, SyncPayload>();
  let sequence = 0;
  const register = (value: SyncPayload, version = 1, deviceId = 'remote'): SyncedFile => {
    const ciphertext = `cipher-${sequence += 1}`;
    payloads.set(ciphertext, value);
    return {
      meta: {
        version,
        updatedAt: NOW + sequence,
        deviceId,
        deviceName: deviceId,
        appVersion: 'test',
        iv: '',
        salt: '',
        algorithm: 'AES-256-GCM',
        kdf: 'PBKDF2',
        kdfIterations: 1,
        ...(value.convergentSync ? { syncSchemaVersion: 2 as const } : {}),
      },
      payload: ciphertext,
    };
  };
  EncryptionService.encryptPayload = async (
    value,
    _password,
    deviceId,
    _deviceName,
    _version,
    existingVersion,
  ) => register(value, (existingVersion ?? 0) + 1, deviceId);
  EncryptionService.decryptPayload = async (file) => {
    const value = payloads.get(file.payload);
    if (!value) throw new Error('unknown test ciphertext');
    return value;
  };
  return {
    register,
    restore: () => {
      EncryptionService.encryptPayload = originalEncrypt;
      EncryptionService.decryptPayload = originalDecrypt;
    },
  };
}

/**
 * Mirrors the production appliers: rebase over the newest local payload inside
 * the apply, then report what was actually written.
 */
function rebasingApplier(
  live: { current: SyncPayload },
  written: SyncPayload[],
  contexts: Array<SyncApplyContext | undefined>,
) {
  return async (
    incoming: SyncPayload,
    commitReplica: () => Promise<void>,
    context?: SyncApplyContext,
  ): Promise<SyncAppliedPayload> => {
    contexts.push(context);
    const toApply = context?.capturedPayload
      ? rebaseSyncPayloadOverLiveLocalEdits(context.capturedPayload, live.current, incoming, {
        preserveDeletions: context.preserveDeletions === true,
      })
      : incoming;
    written.push(toApply);
    await commitReplica();
    return toApply === incoming ? undefined : toApply;
  };
}

test('an edit made during a cycle is folded over the merged payload instead of being reverted', async () => {
  const encryption = installEncryptionDouble();
  try {
    const captured = payload('base-label');
    const state = createConvergentSyncStateFromPayload(captured, 'seed', NOW);
    // Remote renamed host-1 and added host-2 while the user was editing.
    const remoteState = applyLegacySyncPayload(
      state,
      captured,
      payload('remote-label', [{ id: 'host-2', label: 'remote-only' }]),
      'remote-device',
      NOW + 1000,
    );
    const github = adapter(encryption.register(withConvergentSyncEnvelope(remoteState, { syncedAt: NOW + 1000 })));
    const subject = manager(state, { github });

    const live = { current: payload('local-edit-label') };
    const written: SyncPayload[] = [];
    const contexts: Array<SyncApplyContext | undefined> = [];
    const results = await syncConvergentProvidersUnlockedImpl.call(subject, captured, {
      now: () => NOW + 2000,
      jitter: async () => {},
      applyPayload: rebasingApplier(live, written, contexts),
    });

    assert.equal(results.get('github')?.success, true);
    assert.equal(contexts.length, 1, 'a converged cycle applies exactly once');
    assert.equal(contexts[0]?.capturedPayload, captured, 'the applier is told which snapshot the cycle started from');
    assert.deepEqual(
      hostLabels(written[0]),
      ['host-1:local-edit-label', 'host-2:remote-only'],
      'both the mid-cycle edit and the remote addition reach the vault',
    );
    assert.equal(subject.state.pendingLocalSync, true, 'the newer local value still needs an upload');

    // Retry: the vault now holds what was written, so nothing is re-derived as
    // a deletion of the remote-only host.
    live.current = written[0];
    const retryWritten: SyncPayload[] = [];
    const retry = await syncConvergentProvidersUnlockedImpl.call(subject, written[0], {
      now: () => NOW + 3000,
      jitter: async () => {},
      applyPayload: rebasingApplier(live, retryWritten, []),
    });
    assert.equal(retry.get('github')?.success, true);
    const uploaded = await EncryptionService.decryptPayload(github.remote!, 'pw');
    assert.deepEqual(
      (uploaded.hosts ?? []).map((entry) => entry.id).sort(),
      ['host-1', 'host-2'],
      'the remote-only host is never uploaded as a deletion',
    );
    assert.equal(
      hostLabels(materializeSyncPayloadFromConvergentState(subject.replica, { syncedAt: NOW }))[0],
      'host-1:local-edit-label',
    );
  } finally {
    encryption.restore();
  }
});

test('a cycle with no mid-cycle edit applies its merged payload unchanged', async () => {
  const encryption = installEncryptionDouble();
  try {
    const captured = payload('base-label');
    const state = createConvergentSyncStateFromPayload(captured, 'seed', NOW);
    const remoteState = applyLegacySyncPayload(state, captured, payload('remote-label'), 'remote-device', NOW + 1000);
    const github = adapter(encryption.register(withConvergentSyncEnvelope(remoteState, { syncedAt: NOW + 1000 })));
    const subject = manager(state, { github });

    const live = { current: captured };
    const written: SyncPayload[] = [];
    const results = await syncConvergentProvidersUnlockedImpl.call(subject, captured, {
      now: () => NOW + 2000,
      jitter: async () => {},
      applyPayload: rebasingApplier(live, written, []),
    });

    const result = results.get('github');
    assert.equal(result?.success, true);
    assert.equal(result?.mergedPayloadApplied, true);
    assert.equal(subject.state.pendingLocalSync, false);
    assert.equal(
      hostLabels(written[0])[0],
      'host-1:remote-label',
      'the merged payload is written as-is when the vault did not move',
    );
  } finally {
    encryption.restore();
  }
});

test('rebase keeps newer local values, remote additions, and mid-cycle chat changes', () => {
  const captured: SyncPayload = {
    ...payload('base-label'),
    aiSessions: [{
      id: 'chat', title: 'Chat', agentId: 'catty', scope: { type: 'global' },
      createdAt: NOW, updatedAt: NOW, messages: [],
    }],
  };
  const live: SyncPayload = {
    ...payload('local-edit-label'),
    aiSessions: [
      ...captured.aiSessions!,
      {
        id: 'new-chat', title: 'New', agentId: 'catty', scope: { type: 'global' },
        createdAt: NOW + 10, updatedAt: NOW + 10, messages: [],
      },
    ],
  };
  const incoming: SyncPayload = payload('remote-label', [{ id: 'host-2', label: 'remote-only' }]);

  const rebased = rebaseSyncPayloadOverLiveLocalEdits(captured, live, incoming);
  assert.notEqual(rebased, incoming);
  assert.deepEqual(hostLabels(rebased), ['host-1:local-edit-label', 'host-2:remote-only']);
  assert.deepEqual(
    (rebased.aiSessions ?? []).map((session) => session.id).sort(),
    ['chat', 'new-chat'],
    'a chat created mid-cycle is not deleted by the apply',
  );

  // Unchanged vault: the payload is handed back untouched (same reference), so
  // callers can tell "rebased" from "nothing happened".
  assert.equal(rebaseSyncPayloadOverLiveLocalEdits(captured, captured, incoming), incoming);
});

test('preferLocal with a failed upload does not turn the next cycle into a deletion of remote data', async () => {
  const encryption = installEncryptionDouble();
  try {
    const base = payload('base-label');
    const state = createConvergentSyncStateFromPayload(base, 'seed', NOW);
    const remoteState = applyLegacySyncPayload(
      state,
      base,
      payload('base-label', [{ id: 'host-2', label: 'remote-only' }]),
      'remote-device',
      NOW + 1000,
    );
    const github = adapter(encryption.register(withConvergentSyncEnvelope(remoteState, { syncedAt: NOW + 1000 })));
    github.failUpload = true;
    const subject = manager(state, { github });
    subject.state.syncStrategy = 'preferLocal';

    const live = { current: payload('local-edit-label') };
    const failed = await syncConvergentProvidersUnlockedImpl.call(subject, live.current, {
      now: () => NOW + 2000,
      jitter: async () => {},
      applyPayload: rebasingApplier(live, [], []),
    });
    assert.equal(failed.get('github')?.success, false);
    // The replica may only hold dots derived from the local payload, so the
    // vault that still lacks host-2 must not read as "the user deleted it".
    const replicaAfterFailure = materializeSyncPayloadFromConvergentState(subject.replica, { syncedAt: NOW });
    assert.deepEqual(
      (replicaAfterFailure.hosts ?? []).map((entry) => entry.id),
      ['host-1'],
      'a failed cycle must not persist remote-only entities',
    );

    github.failUpload = false;
    const written: SyncPayload[] = [];
    const retry = await syncConvergentProvidersUnlockedImpl.call(subject, live.current, {
      now: () => NOW + 3000,
      jitter: async () => {},
      applyPayload: rebasingApplier(live, written, []),
    });
    assert.equal(retry.get('github')?.success, true);
    const uploaded = await EncryptionService.decryptPayload(github.remote!, 'pw');
    assert.deepEqual(
      (uploaded.hosts ?? []).map((entry) => entry.id).sort(),
      ['host-1', 'host-2'],
      'the retry keeps the remote-only host and pushes the local edit',
    );
    assert.deepEqual(
      (uploaded.hosts ?? []).map((entry) => `${entry.id}:${entry.label}`).sort(),
      ['host-1:local-edit-label', 'host-2:remote-only'],
    );
    assert.deepEqual(hostLabels(written[0]).sort(), ['host-1:local-edit-label', 'host-2:remote-only']);
  } finally {
    encryption.restore();
  }
});
