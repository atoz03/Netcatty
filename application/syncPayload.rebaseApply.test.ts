import test from 'node:test';
import assert from 'node:assert/strict';

import type { SyncApplyContext, SyncPayload } from '../domain/sync.ts';

const NOW = 1_700_000_000_000;

function installLocalStorageStub(): void {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      clear: () => store.clear(),
      getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
      setItem: (key: string, value: string) => store.set(key, String(value)),
      removeItem: (key: string) => store.delete(key),
    },
    configurable: true,
  });
}

function payload(label: string): SyncPayload {
  return {
    hosts: [{
      id: 'host-1',
      label,
      hostname: 'example.com',
      port: 22,
      username: 'root',
      tags: [],
      os: 'linux',
    }],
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

function hostLabel(value: SyncPayload): string | undefined {
  return value.hosts?.[0]?.label;
}

test('prepareRebasedPayloadApply folds edits made after preparation into the write', async () => {
  installLocalStorageStub();
  const { prepareRebasedPayloadApply } = await import('./syncPayload.ts');

  const captured = payload('base');
  let live = payload('prepared-edit');
  const prepared: string[] = [];
  const written: string[] = [];

  const context: SyncApplyContext = {
    capturedPayload: captured,
    readLiveLocalPayload: async () => live,
  };
  const apply = await prepareRebasedPayloadApply(context, payload('remote'), async (candidate) => {
    prepared.push(hostLabel(candidate) ?? '');
    return async () => {
      written.push(hostLabel(candidate) ?? '');
    };
  });

  // The first preparation already rebases over the edit that landed mid-cycle.
  assert.deepEqual(prepared, ['prepared-edit']);
  // Another edit lands while the protective backup runs.
  live = payload('later-edit');
  await apply.apply();

  assert.deepEqual(prepared, ['prepared-edit', 'later-edit'], 'the write re-prepares for the newest local value');
  assert.deepEqual(written, ['later-edit']);
  assert.equal(hostLabel(apply.appliedPayload()), 'later-edit');
});

test('prepareRebasedPayloadApply writes the incoming payload untouched without a reader', async () => {
  installLocalStorageStub();
  const { prepareRebasedPayloadApply } = await import('./syncPayload.ts');

  const captured = payload('base');
  const written: string[] = [];
  const apply = await prepareRebasedPayloadApply(
    { capturedPayload: captured },
    payload('remote'),
    async (candidate) => async () => {
      written.push(hostLabel(candidate) ?? '');
    },
  );

  await apply.apply();
  assert.deepEqual(
    written,
    ['remote'],
    'no reader means no rebase: a differently shaped payload must never be compared',
  );
  assert.equal(apply.appliedPayload(), apply.payload);
});
