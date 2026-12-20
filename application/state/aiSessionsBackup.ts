import type { AISession } from '../../infrastructure/ai/types';
import { aiSessionTranscriptsEqual, mergeAiSessionLists } from '../../domain/syncMerge';

/**
 * Renderer-side logic for the AI session durability layer (issue #4015 R2
 * follow-up): a disk mirror of the localStorage session store plus a
 * restore-on-empty-store boot path. The IPC plumbing lives in
 * `electron/bridges/aiSessionsBackupBridge.cjs`; this module keeps the
 * decisions pure so they can be tested without Electron.
 */

/** Debounce window: at most one backup write per mutation burst (~2s). */
export const AI_SESSIONS_BACKUP_DEBOUNCE_MS = 2000;

/**
 * 分块备份时每条 IPC 的目标字符数。远小于主进程单条 64 MB 上限，渲染进程不再
 * 需要为整库生成一个巨大的字符串；单个会话超过该值时独占一块。
 */
export const AI_SESSIONS_BACKUP_CHUNK_CHARS = 4 * 1024 * 1024;

export interface AiSessionsBackupBridge {
  aiSessionsBackupWrite?: (payload: { json: string }) => Promise<{ ok: boolean }>;
  aiSessionsBackupWriteBegin?: (payload: { id: string }) => Promise<{ ok: boolean; error?: string }>;
  aiSessionsBackupWriteChunk?: (payload: { id: string; chunk: string }) => Promise<{ ok: boolean; error?: string }>;
  aiSessionsBackupWriteCommit?: (payload: { id: string }) => Promise<{ ok: boolean; error?: string; file?: string }>;
  aiSessionsBackupWriteAbort?: (payload: { id: string }) => Promise<{ ok: boolean }>;
  aiSessionsBackupReadLatest?: () => Promise<{ ok: boolean; json?: string }>;
  aiSessionsBackupExport?: (payload: { json: string }) => Promise<{ success: boolean; filePath?: string }>;
  aiSessionsBackupImport?: () => Promise<{ success: boolean; json?: string; canceled?: boolean }>;
}

/**
 * Parse the live sessions store once, returning both whether it is usable and
 * its sessions. The history is often several MB; the helpers below used to
 * parse it twice per call, and mount ran them back to back (five parses).
 */
export function parseSessionsStore(raw: string | null | undefined): { valid: boolean; sessions: AISession[] } {
  if (raw == null || raw === '') return { valid: false, sessions: [] };
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? { valid: true, sessions: parsed as AISession[] }
      : { valid: false, sessions: [] };
  } catch {
    return { valid: false, sessions: [] };
  }
}

/** Restore only when the live store is missing or malformed. A valid empty
 * array represents an intentional deletion and must remain authoritative. */
export function isMissingOrCorruptSessionsStore(raw: string | null | undefined): boolean {
  return !parseSessionsStore(raw).valid;
}

/** Read the live sessions array from a raw localStorage string. Returns [] when
 * missing/corrupt (including parseable non-arrays such as `{}`), so callers never
 * treat a non-array as AISession[]. */
export function readLiveSessionsArray(raw: string | null | undefined): AISession[] {
  return parseSessionsStore(raw).sessions;
}

/**
 * Parse a backup payload into sessions. Returns null when the payload is
 * corrupt or malformed (ignored gracefully); also drops entries without a
 * usable required fields. Backup generations are written by the same serializer as the
 * live store, so entries are expected to be full AISession objects.
 */

export function parseBackupSessions(json: string | null | undefined): AISession[] | null {
  if (typeof json !== 'string' || json === '') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const sessions = parsed.filter(
    (entry): entry is AISession => (
      typeof entry === 'object' && entry !== null
      && typeof (entry as AISession).id === 'string'
      && typeof (entry as AISession).title === 'string'
      && typeof (entry as AISession).agentId === 'string'
      && typeof (entry as AISession).scope === 'object'
      && (entry as AISession).scope !== null
      && typeof (entry as AISession).scope.type === 'string'
      && Array.isArray((entry as AISession).messages)
      && (entry as AISession).messages.every(message => (
        typeof message === 'object' && message !== null
        && typeof message.id === 'string'
        && typeof message.role === 'string'
        && typeof message.content === 'string'
        && typeof message.timestamp === 'number'
        && Number.isFinite(message.timestamp)
      ))
      && typeof (entry as AISession).updatedAt === 'number'
      && Number.isFinite((entry as AISession).updatedAt)
    ),
  );
  return sessions.length > 0 ? sessions : null;
}

/**
 * Decide whether to restore on boot: only when the live store is missing or corrupt AND
 * the backup actually contains at least one session.
 */
export function shouldRestoreFromBackup(
  liveRaw: string | null | undefined,
  backupJson: string | null | undefined,
): boolean {
  if (!isMissingOrCorruptSessionsStore(liveRaw)) return false;
  const sessions = parseBackupSessions(backupJson);
  return sessions != null && sessions.length > 0;
}

/**
 * Merge an imported backup into the current store: entries are keyed by id
 * and the newer `updatedAt` wins. Explicit user action, so it may overwrite
 * the live store (unlike the boot restore, which is empty-only).
 */
export function mergeImportedSessions(current: AISession[], imported: AISession[]): AISession[] {
  const byId = new Map<string, AISession>();
  for (const session of current) byId.set(session.id, session);
  for (const session of imported) {
    const existing = byId.get(session.id);
    if (!existing || (session.updatedAt ?? 0) >= (existing.updatedAt ?? 0)) {
      byId.set(session.id, session);
    }
  }
  return Array.from(byId.values()).sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
}

export type AiSessionsImportMode = 'merge' | 'replace';
export type AiSessionsImportResult = Record<'added' | 'merged' | 'replaced' | 'skipped', number>;

/** Explicit file imports keep local turns and bindings unless replacement was selected. */
export function planAiSessionsImport(
  current: AISession[],
  imported: AISession[],
  mode: AiSessionsImportMode,
  shouldSkip: (id: string) => boolean,
) {
  const byId = new Map(current.map(session => [session.id, session]));
  const changes = new Map<string, Exclude<keyof AiSessionsImportResult, 'skipped'>>();
  const resetNativeSessions: string[] = [];
  const uniqueImported = mergeImportedSessions([], imported);
  for (const entry of uniqueImported) {
    if (shouldSkip(entry.id)) continue;
    const previous = byId.get(entry.id);
    if (!previous) {
      const addedEntry = mode === 'replace'
        ? {
            ...entry,
            historyReset: {
              at: Math.max(Date.now(), (entry.historyReset?.at ?? 0) + 1),
              id: crypto.randomUUID(),
            },
          }
        : entry;
      byId.set(entry.id, addedEntry);
      changes.set(entry.id, 'added');
      continue;
    }
    if (mode === 'merge' && entry.agentId !== previous.agentId) continue;
    const reset = mode === 'replace'
      ? { at: Math.max(Date.now(), (previous.historyReset?.at ?? 0) + 1, (entry.historyReset?.at ?? 0) + 1), id: crypto.randomUUID() }
      : previous.historyReset;
    const candidate = mode === 'replace'
      ? {
          ...entry,
          // Keep the backup's exact message membership while hydrating any
          // metadata-only attachments from matching local messages.
          messages: mergeAiSessionLists([previous], [{ ...entry, historyReset: reset }])[0].messages,
        }
      : {
          ...mergeAiSessionLists([previous], [{ ...entry, historyReset: previous.historyReset }])[0],
          scope: previous.scope,
          scopeDangling: previous.scopeDangling,
          scopeOrigin: previous.scopeOrigin,
          workspaceNameSnapshot: previous.workspaceNameSnapshot,
        };
    const transcriptChanged = previous.agentId !== candidate.agentId || !aiSessionTranscriptsEqual(previous, candidate);
    const next = {
      ...candidate,
      historyReset: reset,
      externalSessionId: transcriptChanged ? undefined : previous.externalSessionId,
    };
    if (JSON.stringify(previous) === JSON.stringify(next)) continue;
    byId.set(entry.id, next);
    changes.set(entry.id, mode === 'replace' ? 'replaced' : 'merged');
    if (transcriptChanged) resetNativeSessions.push(entry.id);
  }
  return { sessions: [...byId.values()], changes, resetNativeSessions, importCount: uniqueImported.length };
}

/**
 * A mirror payload, or a lazy producer for it that runs only when the debounce
 * timer or `flushNow()` actually writes (#4376).
 */
export type BackupMirrorInput<T = string> = T | (() => T);

/**
 * Debounced mirror scheduler. One rolling timer per process: the last
 * mutation batch wins, and the write happens `debounceMs` after the batch
 * settles (at most once per batch, per the durability spec).
 *
 * 载荷按引用保存，序列化推迟到真正写出时（见 `writeSessionsBackupGeneration`）：
 * 流式回复期间每 500ms 一次的存储写入只替换引用，不再每次把整库转成 JSON。
 * 调用方必须传入不可变的会话数组（React 状态本身即如此）。
 * Also accepts a lazy producer (e.g. `() => JSON.stringify(...)`), which is
 * invoked only for the payload that is finally written; superseded and reset
 * producers never run.
 */
export class DebouncedBackupMirror<T = string> {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pending: { input: BackupMirrorInput<T> } | null = null;

  constructor(
    private readonly write: (payload: T) => void,
    private readonly debounceMs: number = AI_SESSIONS_BACKUP_DEBOUNCE_MS,
  ) {}

  schedule(input: BackupMirrorInput<T>) {
    this.pending = { input };
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.writePending();
    }, this.debounceMs);
  }

  flushNow() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.writePending();
  }

  reset() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.pending = null;
  }

  private writePending() {
    const pending = this.pending;
    this.pending = null;
    if (!pending) return;
    const { input } = pending;
    this.write(typeof input === 'function' ? (input as () => T)() : (input as T));
  }
}

let backupGenerationCounter = 0;

function nextBackupGenerationId(): string {
  backupGenerationCounter = (backupGenerationCounter + 1) % Number.MAX_SAFE_INTEGER;
  return `${Date.now().toString(36)}-${backupGenerationCounter.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * 把会话数组写成一代磁盘备份，文件内容与 `JSON.stringify(sessions)` 完全一致。
 *
 * 桥支持分块接口时，逐个会话序列化并按 `chunkChars` 聚合成块发送：渲染进程峰值
 * 只有一块加一个会话的字符串，单条 IPC 也远低于主进程 64 MB 上限，因此超过
 * 64 MB 的主机归档仍能得到备份。所有 IPC 同步依次发出、不等待结果，主进程按
 * 到达顺序串行处理，beforeunload 时调用也能完整送达。旧桥（只有 `write`）退回
 * 整库一次写入。返回最后一步 IPC 的结果（前面任何一块失败都会让它报告失败）；
 * null 表示没有可用的写入接口。
 */
function sendSessionsBackupGeneration(
  bridge: AiSessionsBackupBridge | undefined,
  sessions: readonly AISession[],
  chunkChars: number,
): Promise<{ ok: boolean }> | null {
  if (!bridge) return null;
  const swallow = (promise: Promise<unknown> | undefined) => { void promise?.catch(() => {}); };
  if (
    bridge.aiSessionsBackupWriteBegin
    && bridge.aiSessionsBackupWriteChunk
    && bridge.aiSessionsBackupWriteCommit
  ) {
    const id = nextBackupGenerationId();
    swallow(bridge.aiSessionsBackupWriteBegin({ id }));
    try {
      let chunk = '[';
      for (let index = 0; index < sessions.length; index += 1) {
        const part = (index === 0 ? '' : ',') + JSON.stringify(sessions[index]);
        if (chunk.length > 0 && chunk.length + part.length > chunkChars) {
          swallow(bridge.aiSessionsBackupWriteChunk({ id, chunk }));
          chunk = '';
        }
        chunk += part;
      }
      chunk += ']';
      swallow(bridge.aiSessionsBackupWriteChunk({ id, chunk }));
    } catch (error) {
      swallow(bridge.aiSessionsBackupWriteAbort?.({ id }));
      throw error;
    }
    return bridge.aiSessionsBackupWriteCommit({ id });
  }
  if (!bridge.aiSessionsBackupWrite) return null;
  return bridge.aiSessionsBackupWrite({ json: JSON.stringify(sessions) });
}

/** 发出一代备份而不等待结果。返回 false 表示没有可用的写入接口。 */
export function writeSessionsBackupGeneration(
  bridge: AiSessionsBackupBridge | undefined,
  sessions: readonly AISession[],
  chunkChars: number = AI_SESSIONS_BACKUP_CHUNK_CHARS,
): boolean {
  const result = sendSessionsBackupGeneration(bridge, sessions, chunkChars);
  void result?.catch(() => {});
  return result !== null;
}

/** 写出一代备份并等主进程确认已落盘。即将覆盖这些会话的调用方必须先得到 true。 */
export async function saveSessionsBackupGeneration(
  bridge: AiSessionsBackupBridge | undefined,
  sessions: readonly AISession[],
  chunkChars: number = AI_SESSIONS_BACKUP_CHUNK_CHARS,
): Promise<boolean> {
  return (await sendSessionsBackupGeneration(bridge, sessions, chunkChars))?.ok === true;
}
