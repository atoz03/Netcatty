import { installBrowserLockFixture } from './testSupport/browserLockFixture';
import test from 'node:test';
import assert from 'node:assert/strict';
import type { AISession } from '../infrastructure/ai/types';
import type { SyncPayload } from '../domain/sync';

installBrowserLockFixture();

const storage = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => storage.set(key, value),
  removeItem: (key: string) => storage.delete(key),
} });
Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() });
const keys = await import('../infrastructure/config/storageKeys');
const snapshots = await import('./state/aiStateSnapshots');
const { getAISessionsSnapshot } = await import('./state/aiSessionsStore');
const { collectAiSessionsForSync, prepareRebasedPayloadApply, prepareSyncPayloadApply } = await import('./syncPayload');

const chat = (id: string, content = 'Inspect', updatedAt = 2): AISession => ({
  id, title: id, agentId: 'catty', scope: { type: 'global' }, createdAt: 1, updatedAt,
  messages: [{ id: `${id}-message`, role: 'user', content, timestamp: 1, updatedAt }],
});
const vault = (aiSessions: SyncPayload['aiSessions']): SyncPayload =>
  ({ hosts: [], keys: [], identities: [], snippets: [], customGroups: [], aiSessions, syncedAt: 1 });
const saveLocal = (sessions: AISession[]) => {
  snapshots.setLatestAISessionsSnapshot(sessions);
  snapshots.writeSessionsForStorage(sessions);
};

test('a rebased sync write respects chats created, edited and deleted while the cycle ran', async () => {
  storage.set(keys.STORAGE_KEY_CLOUD_SYNC_AI_SESSIONS, JSON.stringify({ enabled: true }));
  snapshots.markAiSessionsHydrationComplete();
  const original = ['common', 'deleted-locally', 'edited-locally', 'deleted-remotely'].map((id) => chat(id));
  saveLocal(original);
  const captured = vault(collectAiSessionsForSync());

  // While the cycle is on the network: one chat deleted, one edited, two created.
  const edited = chat('edited-locally', 'Edited during sync', 5);
  const local = [original[0], edited, original[3], chat('added-locally'), chat('added-then-deleted')];
  saveLocal(local);
  const incoming = vault([...captured.aiSessions!.slice(0, 2), chat('added-remotely')]);

  const prepared = await prepareRebasedPayloadApply(
    { capturedPayload: captured, readLiveLocalPayload: () => vault(collectAiSessionsForSync()) },
    incoming,
    (toApply, aiSessionBaseline) => prepareSyncPayloadApply(toApply, {
      // The vault import runs after the last re-read and before chats are written.
      importVaultData: () => saveLocal(local.filter((entry) => entry.id !== 'added-then-deleted')),
    }, { aiSessionBaseline }),
  );
  await prepared.apply();

  const result = getAISessionsSnapshot().sessions;
  assert.deepEqual(
    result.map((entry) => entry.id).sort(),
    ['added-locally', 'added-remotely', 'common', 'edited-locally'],
  );
  assert.equal(result.find((entry) => entry.id === 'edited-locally')?.messages[0].content, 'Edited during sync');
});
