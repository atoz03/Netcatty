import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  forgetChatOpenedTerminalSessions,
  forgetClosedTerminalSessionsForChats,
  listChatOpenedTerminalSessionIds,
  recordChatOpenedTerminalSession,
  resetChatOpenedTerminalSessionsForTests,
} from './chatOpenedTerminalSessions';

describe('chat-opened terminal sessions', () => {
  afterEach(() => resetChatOpenedTerminalSessionsForTests());

  it('records host_open sessions per chat, ignoring blanks and duplicates', () => {
    recordChatOpenedTerminalSession('chat-a', 'tab-1');
    recordChatOpenedTerminalSession('chat-a', 'tab-1');
    recordChatOpenedTerminalSession('chat-a', ' tab-2 ');
    recordChatOpenedTerminalSession('chat-b', 'tab-3');
    recordChatOpenedTerminalSession(undefined, 'tab-4');
    recordChatOpenedTerminalSession('chat-a', '');
    assert.deepEqual(listChatOpenedTerminalSessionIds('chat-a'), ['tab-1', 'tab-2']);
    assert.deepEqual(listChatOpenedTerminalSessionIds('chat-b'), ['tab-3']);
    assert.deepEqual(listChatOpenedTerminalSessionIds('chat-c'), []);
    assert.deepEqual(listChatOpenedTerminalSessionIds(undefined), []);
  });

  it('forgets closed tabs for every chat and whole chats when they are deleted', () => {
    recordChatOpenedTerminalSession('chat-a', 'tab-1');
    recordChatOpenedTerminalSession('chat-a', 'tab-2');
    recordChatOpenedTerminalSession('chat-b', 'tab-1');
    forgetClosedTerminalSessionsForChats(['tab-1']);
    assert.deepEqual(listChatOpenedTerminalSessionIds('chat-a'), ['tab-2']);
    assert.deepEqual(listChatOpenedTerminalSessionIds('chat-b'), []);
    forgetChatOpenedTerminalSessions(['chat-a']);
    assert.deepEqual(listChatOpenedTerminalSessionIds('chat-a'), []);
  });
});
