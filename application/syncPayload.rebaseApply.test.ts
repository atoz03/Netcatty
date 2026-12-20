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

function hostLabels(value: SyncPayload): string[] {
  return (value.hosts ?? []).map((entry) => `${entry.id}:${entry.label}`);
}

function withHosts(base: SyncPayload, hosts: Array<[id: string, label: string]>): SyncPayload {
  return {
    ...base,
    hosts: hosts.map(([id, label]) => ({ ...base.hosts![0]!, id, label, hostname: `${id}.example.com` })),
  };
}

test('prepareRebasedPayloadApply writes the incoming payload when the vault did not move', async () => {
  installLocalStorageStub();
  const { prepareRebasedPayloadApply } = await import('./syncPayload.ts');

  // Regression: the final re-check used to rebase the prepared payload over
  // the not-yet-written vault, so every incoming change read as a local revert
  // and the pre-sync vault was written back.
  const captured = withHosts(payload('base'), [['host-1', 'base']]);
  const incoming = withHosts(payload('base'), [['host-1', 'remote-edit'], ['host-2', 'remote-add']]);
  const written: SyncPayload[] = [];
  const apply = await prepareRebasedPayloadApply(
    { capturedPayload: captured, readLiveLocalPayload: async () => captured },
    incoming,
    async (candidate) => async () => {
      written.push(candidate);
    },
  );
  await apply.apply();

  assert.equal(written.length, 1);
  assert.equal(written[0], incoming, 'the incoming payload is written as-is');
  assert.deepEqual(hostLabels(written[0]!), ['host-1:remote-edit', 'host-2:remote-add']);
  assert.equal(apply.appliedPayload(), incoming, 'nothing was rebased, so callers see no pending local edit');
});

test('an edit landing after preparation is folded in without dropping incoming changes', async () => {
  installLocalStorageStub();
  const { prepareRebasedPayloadApply } = await import('./syncPayload.ts');

  const captured = withHosts(payload('base'), [['host-1', 'base'], ['host-3', 'h3']]);
  const incoming = withHosts(payload('base'), [['host-1', 'base'], ['host-2', 'remote-add'], ['host-3', 'h3-remote']]);
  let live = captured;
  const prepared: string[][] = [];
  const written: SyncPayload[] = [];
  const apply = await prepareRebasedPayloadApply(
    { capturedPayload: captured, readLiveLocalPayload: async () => live },
    incoming,
    async (candidate) => {
      prepared.push(hostLabels(candidate));
      return async () => {
        written.push(candidate);
      };
    },
  );
  assert.equal(prepared.length, 1);
  // The user renames host-1 while the protective backup runs.
  live = withHosts(payload('base'), [['host-1', 'backup-window-edit'], ['host-3', 'h3']]);
  await apply.apply();

  assert.equal(prepared.length, 2, 'the moved vault is prepared again before the write');
  assert.deepEqual(
    hostLabels(written[0]!).sort(),
    ['host-1:backup-window-edit', 'host-2:remote-add', 'host-3:h3-remote'],
    'the late local edit, the remote addition and the remote edit all land',
  );
  assert.notEqual(apply.appliedPayload(), incoming, 'callers learn that a local edit is still pending');
});

test('a failed re-preparation writes the payload prepared before the protective backup', async () => {
  installLocalStorageStub();
  const { prepareRebasedPayloadApply } = await import('./syncPayload.ts');

  const captured = payload('base');
  let live = captured;
  let prepareCalls = 0;
  const written: string[] = [];
  const apply = await prepareRebasedPayloadApply(
    { capturedPayload: captured, readLiveLocalPayload: async () => live },
    payload('remote'),
    async (candidate) => {
      prepareCalls += 1;
      if (prepareCalls > 1) throw new Error('credential storage unavailable');
      return async () => {
        written.push(hostLabel(candidate) ?? '');
      };
    },
  );
  live = payload('late-edit');
  const warn = console.warn;
  console.warn = () => {};
  try {
    // Throwing here would leave the apply-in-progress marker set although the
    // vault was never touched.
    await apply.apply();
  } finally {
    console.warn = warn;
  }
  assert.equal(prepareCalls, 2);
  assert.deepEqual(written, ['remote']);
  assert.equal(hostLabel(apply.appliedPayload()), 'remote', 'appliedPayload reports what was written');
});

test('withLiveLocalPayloadReader only fills in a missing reader for a captured cycle', async () => {
  installLocalStorageStub();
  const { withLiveLocalPayloadReader } = await import('./syncPayload.ts');
  const reader = () => payload('live');
  const own = () => payload('own');

  assert.equal(withLiveLocalPayloadReader(undefined, reader), undefined);
  const uncaptured: SyncApplyContext = { preserveDeletions: true };
  assert.equal(withLiveLocalPayloadReader(uncaptured, reader), uncaptured);
  const explicit: SyncApplyContext = { capturedPayload: payload('base'), readLiveLocalPayload: own };
  assert.equal(withLiveLocalPayloadReader(explicit, reader), explicit);
  const filled = withLiveLocalPayloadReader({ capturedPayload: payload('base'), preserveDeletions: true }, reader);
  assert.equal(filled?.readLiveLocalPayload, reader);
  assert.equal(filled?.preserveDeletions, true);
});

function withChats(base: SyncPayload, ids: string[]): SyncPayload {
  return {
    ...base,
    aiSessions: ids.map((id) => ({
      id, title: id, agentId: 'catty', scope: { type: 'global' as const }, createdAt: NOW, updatedAt: NOW, messages: [],
    })),
  };
}

test('prepareRebasedPayloadApply reports the chats each prepared payload already accounts for', async () => {
  installLocalStorageStub();
  const { prepareRebasedPayloadApply } = await import('./syncPayload.ts');
  const baselines: Array<string[] | undefined> = [];
  const prepare = async (_payload: SyncPayload, baseline?: Readonly<NonNullable<SyncPayload['aiSessions']>>) => {
    baselines.push(baseline?.map((entry) => entry.id));
    return async () => {};
  };
  const captured = withChats(payload('base'), ['captured']);
  const incoming = withChats(payload('remote'), ['captured', 'remote']);

  // Vault untouched: the cycle's own snapshot.
  let live = captured;
  const apply = await prepareRebasedPayloadApply(
    { capturedPayload: captured, readLiveLocalPayload: async () => live },
    incoming,
    prepare,
  );
  // Vault moved during the protective backup: the read the payload is rebased over.
  live = withChats(payload('base'), ['captured', 'mid-cycle']);
  await apply.apply();
  assert.deepEqual(baselines, [['captured'], ['captured', 'mid-cycle']]);

  // No snapshot to rebase over: only what the caller says, else the applier's default.
  baselines.length = 0;
  await prepareRebasedPayloadApply({ aiSessionBaseline: captured.aiSessions }, incoming, prepare);
  await prepareRebasedPayloadApply(undefined, incoming, prepare);
  // Chats were not synced when the cycle started: assume nothing was deleted.
  await prepareRebasedPayloadApply({ capturedPayload: payload('base') }, incoming, prepare);
  assert.deepEqual(baselines, [['captured'], undefined, []]);
});
