import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import type { AISession } from '../../infrastructure/ai/types';
import { useAIState } from './useAIState';
import { latestAISessionsSnapshot, setLatestAISessionsSnapshot } from './aiStateSnapshots';

function chat(id: string, content: string, updatedAt: number): AISession {
  return {
    id, title: id, agentId: 'catty', scope: { type: 'terminal', targetId: 't-1', hostIds: ['host-1'] },
    messages: [{ id: `${id}-${content}`, role: 'user', content, timestamp: updatedAt }], createdAt: 1, updatedAt,
  } as AISession;
}

// A single backup IPC message is capped at 64 MB, so the copy saved before a
// replacing import has to use the chunked writer that large host archives need.
test('a replacing import overwrites chats only after a chunked backup of them is saved', async () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost' });
  for (const name of ['window', 'document', 'localStorage', 'CustomEvent', 'Event'] as const) {
    Object.defineProperty(globalThis, name, { configurable: true, value: name === 'window' ? dom.window : dom.window[name] });
  }
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { configurable: true, value: true });

  const live = chat('chat-a', 'live', 20);
  setLatestAISessionsSnapshot([live]);
  let commitOk = false;
  let chunks = '';
  const saved: string[] = [];
  (dom.window as unknown as { netcatty: unknown }).netcatty = {
    aiSessionsBackupWrite: async () => ({ ok: false, error: 'payload-too-large' }),
    aiSessionsBackupWriteBegin: async () => { chunks = ''; return { ok: true }; },
    aiSessionsBackupWriteChunk: async ({ chunk }: { chunk: string }) => { chunks += chunk; return { ok: true }; },
    aiSessionsBackupWriteCommit: async () => { saved.push(chunks); return { ok: commitOk }; },
    aiSessionsBackupImport: async () => ({ success: true, json: JSON.stringify([chat('chat-a', 'archived', 10)]) }),
  };

  let ai: ReturnType<typeof useAIState>;
  function Harness() {
    ai = useAIState();
    return null;
  }
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const contents = () => latestAISessionsSnapshot!.flatMap((session) => session.messages.map((message) => message.content));
  try {
    await act(async () => { root.render(React.createElement(Harness)); });

    saved.length = 0;
    await act(async () => {
      await assert.rejects(ai!.importSessionsBackup('replace'), /Unable to save AI chats before replacing them/);
    });
    assert.deepEqual(contents(), ['live'], 'an unsaved backup leaves the current chats alone');

    commitOk = true;
    saved.length = 0;
    await act(async () => {
      assert.equal((await ai!.importSessionsBackup('replace'))?.replaced, 1);
    });
    assert.deepEqual(JSON.parse(saved[0]), [live], 'the overwritten chats were saved first');
    assert.deepEqual(contents(), ['archived']);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    dom.window.close();
  }
});
