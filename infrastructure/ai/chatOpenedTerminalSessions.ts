/**
 * Renderer mirror of the main process's `host_open` scope merge.
 *
 * When an in-app chat calls `host_open`, main adds the returned session (newly
 * opened or reused) to that chat's MCP scope, so `get_environment` reports it.
 * The renderer gates `terminal_execute` / `terminal_read_context` with its own
 * executor scope (`resolveAIExecutorContext`), which only knows the chat's tab
 * or workspace. This registry records the sessions `host_open` handed to each
 * chat so the executor scope includes the live ones, and both sides agree.
 *
 * Entries are dropped when the terminal closes or the chat is deleted. The
 * reserved External MCP scope is never recorded: it does not use the renderer
 * executor scope.
 */

const sessionIdsByChat = new Map<string, Set<string>>();

export function recordChatOpenedTerminalSession(
  chatSessionId: string | undefined,
  sessionId: string | undefined,
): void {
  const chatId = chatSessionId?.trim();
  const terminalId = sessionId?.trim();
  if (!chatId || !terminalId) return;
  let ids = sessionIdsByChat.get(chatId);
  if (!ids) {
    ids = new Set<string>();
    sessionIdsByChat.set(chatId, ids);
  }
  ids.add(terminalId);
}

export function listChatOpenedTerminalSessionIds(chatSessionId: string | undefined): string[] {
  const chatId = chatSessionId?.trim();
  if (!chatId) return [];
  const ids = sessionIdsByChat.get(chatId);
  return ids ? [...ids] : [];
}

/** Terminal tabs closed: no chat keeps them in scope. */
export function forgetClosedTerminalSessionsForChats(sessionIds: Iterable<string>): void {
  const closed = new Set(sessionIds);
  if (closed.size === 0) return;
  for (const [chatId, ids] of sessionIdsByChat) {
    for (const sessionId of closed) ids.delete(sessionId);
    if (ids.size === 0) sessionIdsByChat.delete(chatId);
  }
}

/** Chats deleted: drop everything they opened. */
export function forgetChatOpenedTerminalSessions(chatSessionIds: Iterable<string>): void {
  for (const chatId of chatSessionIds) {
    sessionIdsByChat.delete(chatId);
  }
}

export function resetChatOpenedTerminalSessionsForTests(): void {
  sessionIdsByChat.clear();
}
