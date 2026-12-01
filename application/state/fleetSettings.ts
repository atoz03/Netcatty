import { useCallback, useEffect, useState } from 'react';
import fleetBlocklistDefaults from '../../lib/fleetCommandBlocklist.json';
import {
  STORAGE_KEY_AI_CATTY_FLEET_MODE,
  STORAGE_KEY_AI_EXTERNAL_MCP_FLEET_MODE,
  STORAGE_KEY_AI_EXTERNAL_MCP_PERMISSION_MODE,
  STORAGE_KEY_AI_FLEET_COMMAND_BLOCKLIST,
} from '../../infrastructure/config/storageKeys';
import type { AIPermissionMode } from '../../infrastructure/ai/types';
import { localStorageAdapter } from '../../infrastructure/persistence/localStorageAdapter';
import { netcattyBridge } from '../../infrastructure/services/netcattyBridge';
import { AI_STATE_CHANGED_EVENT, emitAIStateChanged } from './aiStateEvents';

/**
 * Fleet settings (device-local, never cloud-synced):
 * - External MCP permission mode (inherit | observer | confirm | auto);
 * - External MCP Fleet Mode (full-auto headless SSH for MCP clients);
 * - Catty Fleet Mode (fleet_* tools for the in-app agents);
 * - the catastrophic-only fleet command blocklist.
 *
 * The main process enforces the policy; every write pushes the full policy.
 */

export type ExternalMcpPermissionMode = 'inherit' | AIPermissionMode;

export const EXTERNAL_MCP_PERMISSION_MODES: readonly ExternalMcpPermissionMode[] = Object.freeze([
  'inherit',
  'observer',
  'confirm',
  'auto',
]);

export const DEFAULT_FLEET_COMMAND_BLOCKLIST: readonly string[] = Object.freeze([
  ...fleetBlocklistDefaults.patterns,
]);

const MAX_FLEET_BLOCKLIST_PATTERNS = 200;
const MAX_FLEET_BLOCKLIST_PATTERN_LENGTH = 1000;

export type FleetPolicy = {
  externalPermissionMode: ExternalMcpPermissionMode;
  externalFleetMode: boolean;
  cattyFleetMode: boolean;
  fleetCommandBlocklist: string[];
};

/** One row of the main-process fleet audit ring (no secrets, commands truncated). */
export type FleetAuditEntry = {
  at: string;
  scope: 'external' | 'catty' | 'all';
  tool: string;
  action?: string;
  command?: string;
  path?: string;
  sudo?: boolean;
  hostCount?: number;
  jobId?: string;
  outcome?: string;
  reason?: string;
  summary?: Record<string, unknown>;
  durationMs?: number;
};

export type FleetSettingsBridge = {
  aiMcpSetFleetPolicy?: (policy: FleetPolicy) => Promise<unknown> | unknown;
};

export const FLEET_SETTINGS_STORAGE_KEYS: ReadonlySet<string> = new Set([
  STORAGE_KEY_AI_EXTERNAL_MCP_PERMISSION_MODE,
  STORAGE_KEY_AI_EXTERNAL_MCP_FLEET_MODE,
  STORAGE_KEY_AI_CATTY_FLEET_MODE,
  STORAGE_KEY_AI_FLEET_COMMAND_BLOCKLIST,
]);

/** Storage can be unavailable (tests, locked-down profiles); fall back to the defaults. */
function guarded<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

export function normalizeExternalMcpPermissionMode(value: unknown): ExternalMcpPermissionMode {
  return EXTERNAL_MCP_PERMISSION_MODES.includes(value as ExternalMcpPermissionMode)
    ? (value as ExternalMcpPermissionMode)
    : 'inherit';
}

/** Returns an error message for an invalid pattern, or null when it compiles. */
export function validateFleetBlocklistPattern(pattern: string): string | null {
  const trimmed = pattern.trim();
  if (!trimmed) return 'Pattern is empty';
  if (trimmed.length > MAX_FLEET_BLOCKLIST_PATTERN_LENGTH) return 'Pattern is too long';
  try {
    new RegExp(trimmed, 'i');
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/**
 * Trimmed, unique, compiling patterns only, within the main process's count and
 * length limits (main also skips any pattern that fails to compile).
 */
export function normalizeFleetCommandBlocklist(list: unknown): string[] {
  if (!Array.isArray(list)) return [...DEFAULT_FLEET_COMMAND_BLOCKLIST];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of list) {
    if (typeof entry !== 'string') continue;
    const pattern = entry.trim();
    if (!pattern || seen.has(pattern) || validateFleetBlocklistPattern(pattern)) continue;
    seen.add(pattern);
    out.push(pattern);
    if (out.length >= MAX_FLEET_BLOCKLIST_PATTERNS) break;
  }
  return out;
}

/** Pure mirror of the main-process rule, for settings display. */
export function resolveEffectiveExternalPermissionMode(
  policy: Pick<FleetPolicy, 'externalPermissionMode' | 'externalFleetMode'>,
  globalMode: AIPermissionMode,
): AIPermissionMode {
  if (policy.externalPermissionMode === 'observer') return 'observer';
  if (policy.externalFleetMode) return 'auto';
  if (policy.externalPermissionMode === 'inherit') return globalMode;
  return policy.externalPermissionMode;
}

export function readExternalMcpPermissionMode(): ExternalMcpPermissionMode {
  return guarded(
    () => normalizeExternalMcpPermissionMode(
      localStorageAdapter.readString(STORAGE_KEY_AI_EXTERNAL_MCP_PERMISSION_MODE),
    ),
    'inherit',
  );
}

/** On unless the user explicitly turned it off (an unset key means on). */
export function readExternalMcpFleetMode(): boolean {
  return guarded(() => localStorageAdapter.readBoolean(STORAGE_KEY_AI_EXTERNAL_MCP_FLEET_MODE) !== false, true);
}

/** On unless the user explicitly turned it off (an unset key means on). */
export function readCattyFleetMode(): boolean {
  return guarded(() => localStorageAdapter.readBoolean(STORAGE_KEY_AI_CATTY_FLEET_MODE) !== false, true);
}

export function readFleetCommandBlocklist(): string[] {
  return guarded(() => {
    const stored = localStorageAdapter.read<unknown>(STORAGE_KEY_AI_FLEET_COMMAND_BLOCKLIST);
    return stored == null ? [...DEFAULT_FLEET_COMMAND_BLOCKLIST] : normalizeFleetCommandBlocklist(stored);
  }, [...DEFAULT_FLEET_COMMAND_BLOCKLIST]);
}

export function readFleetPolicy(): FleetPolicy {
  return {
    externalPermissionMode: readExternalMcpPermissionMode(),
    externalFleetMode: readExternalMcpFleetMode(),
    cattyFleetMode: readCattyFleetMode(),
    fleetCommandBlocklist: readFleetCommandBlocklist(),
  };
}

/**
 * Push the stored policy to the main process. Resolves true once it landed and
 * false when the bridge is missing or the push failed. Best-effort: until a
 * policy arrives, the main process uses the same defaults (Fleet Mode on).
 */
export async function pushFleetPolicy(
  bridge: FleetSettingsBridge | undefined = netcattyBridge.get() as FleetSettingsBridge | undefined,
): Promise<boolean> {
  if (typeof bridge?.aiMcpSetFleetPolicy !== 'function') return false;
  try {
    await Promise.resolve(bridge.aiMcpSetFleetPolicy(readFleetPolicy()));
    return true;
  } catch {
    return false;
  }
}

let lastPolicyPush: Promise<boolean> = Promise.resolve(true);

function afterWrite(key: string): void {
  emitAIStateChanged(key);
  lastPolicyPush = pushFleetPolicy();
}

/** Resolves once the most recent settings write has reached the main process. */
export function whenFleetPolicyPushed(): Promise<boolean> {
  return lastPolicyPush;
}

export function writeExternalMcpPermissionMode(mode: ExternalMcpPermissionMode): ExternalMcpPermissionMode {
  const normalized = normalizeExternalMcpPermissionMode(mode);
  localStorageAdapter.writeString(STORAGE_KEY_AI_EXTERNAL_MCP_PERMISSION_MODE, normalized);
  afterWrite(STORAGE_KEY_AI_EXTERNAL_MCP_PERMISSION_MODE);
  return normalized;
}

export function writeExternalMcpFleetMode(enabled: boolean): boolean {
  localStorageAdapter.writeBoolean(STORAGE_KEY_AI_EXTERNAL_MCP_FLEET_MODE, enabled === true);
  afterWrite(STORAGE_KEY_AI_EXTERNAL_MCP_FLEET_MODE);
  return enabled === true;
}

export function writeCattyFleetMode(enabled: boolean): boolean {
  localStorageAdapter.writeBoolean(STORAGE_KEY_AI_CATTY_FLEET_MODE, enabled === true);
  afterWrite(STORAGE_KEY_AI_CATTY_FLEET_MODE);
  return enabled === true;
}

export function writeFleetCommandBlocklist(list: readonly string[]): string[] {
  const normalized = normalizeFleetCommandBlocklist([...list]);
  localStorageAdapter.write(STORAGE_KEY_AI_FLEET_COMMAND_BLOCKLIST, normalized);
  afterWrite(STORAGE_KEY_AI_FLEET_COMMAND_BLOCKLIST);
  return normalized;
}

export function resetFleetCommandBlocklist(): string[] {
  return writeFleetCommandBlocklist(DEFAULT_FLEET_COMMAND_BLOCKLIST);
}

/** Calls `onChange` after any fleet setting changes, in this window or another. */
function subscribeFleetSettings(onChange: () => void): () => void {
  const sync = (key: string | null) => {
    if (key !== null && !FLEET_SETTINGS_STORAGE_KEYS.has(key)) return;
    onChange();
  };
  const handleStorage = (event: StorageEvent) => sync(event.key);
  const handleLocal = (event: Event) => sync((event as CustomEvent<{ key?: string }>).detail?.key ?? null);
  window.addEventListener('storage', handleStorage);
  window.addEventListener(AI_STATE_CHANGED_EVENT, handleLocal);
  return () => {
    window.removeEventListener('storage', handleStorage);
    window.removeEventListener(AI_STATE_CHANGED_EVENT, handleLocal);
  };
}

/** Live Catty Fleet Mode flag for the chat runtime (read-only). */
export function useCattyFleetMode(): boolean {
  const [enabled, setEnabled] = useState<boolean>(readCattyFleetMode);
  useEffect(() => subscribeFleetSettings(() => setEnabled(readCattyFleetMode())), []);
  return enabled;
}

/** Settings UI state; stays in sync across windows and with non-React writers. */
export function useFleetSettingsState() {
  const [policy, setPolicy] = useState<FleetPolicy>(readFleetPolicy);

  useEffect(() => subscribeFleetSettings(() => setPolicy(readFleetPolicy())), []);

  const setExternalPermissionMode = useCallback((mode: ExternalMcpPermissionMode) => {
    writeExternalMcpPermissionMode(mode);
    setPolicy(readFleetPolicy());
  }, []);
  const setExternalFleetMode = useCallback((enabled: boolean) => {
    writeExternalMcpFleetMode(enabled);
    setPolicy(readFleetPolicy());
  }, []);
  const setCattyFleetMode = useCallback((enabled: boolean) => {
    writeCattyFleetMode(enabled);
    setPolicy(readFleetPolicy());
  }, []);
  const setFleetCommandBlocklist = useCallback((list: readonly string[]) => {
    writeFleetCommandBlocklist(list);
    setPolicy(readFleetPolicy());
  }, []);
  const resetBlocklist = useCallback(() => {
    resetFleetCommandBlocklist();
    setPolicy(readFleetPolicy());
  }, []);

  return {
    policy,
    setExternalPermissionMode,
    setExternalFleetMode,
    setCattyFleetMode,
    setFleetCommandBlocklist,
    resetFleetCommandBlocklist: resetBlocklist,
  };
}
