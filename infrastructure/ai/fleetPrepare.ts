/**
 * Fleet target preparation (vault renderer).
 *
 * Resolves a fleet selector against the vault, builds headless SSH connection
 * plans with the same builder as connection tests / Monitor, and pushes them
 * straight to the SSH worker (preload `fleetPrepare` → IPC). Plans carry
 * secrets; the summaries returned to the main process never do.
 */
import type { GroupConfig, Host, Identity, KnownHost, ProxyProfile, SSHKey, TerminalSettings } from '../../domain/models';
import { buildHostConnectionTestPlan } from '../../domain/hostConnectionTest';
import { resolveHostAutofillPassword } from '../../domain/sshAuth';
import { hostRestrictsExtraSshChannels, resolveHostOs } from '../../domain/host';
import { isSavedVaultHost } from '../../domain/ephemeralHosts';
import { normalizeGroupTargetPath } from '../../domain/hostGroupPathMutations';
import { createKnownHostFromHostKeyInfo } from '../../domain/knownHosts';
import { getEffectiveKnownHosts } from '../syncHelpers';
import { netcattyBridge } from '../services/netcattyBridge';
import { isFailedResult } from '../../lib/resultNarrowing';

export const FLEET_MAX_HOSTS_PER_REQUEST = 500;
export const FLEET_DEFAULT_HOSTS_LIMIT = 200;
const MAX_AMBIGUOUS_CANDIDATES = 10;
const FLEET_AUTH_READY_TIMEOUT_MS = 60_000;

export type FleetSelector = {
  hosts?: string[];
  group?: string;
  tags?: string[];
  query?: string;
  all?: boolean;
  exclude?: string[];
};

export type FleetHostSummary = {
  hostId: string;
  label: string;
  hostname: string;
  username: string;
  port: number;
  group: string;
  tags: string[];
  os: string;
};

export type FleetSkipStatus = 'unsupported' | 'auth_interactive_required' | 'error';

export type FleetSkippedHost = {
  hostId: string;
  label: string;
  hostname: string;
  status: FleetSkipStatus;
  error: string;
};

/** Sent only to the SSH worker. Never returned through the vault agent. */
export type FleetConnectionPlan = {
  hostId: string;
  label: string;
  options: Record<string, unknown>;
  sudoPassword?: string;
};

export type FleetCandidate = { hostId: string; label: string; hostname: string };

export type FleetPrepareBridge = (payload: { plans: FleetConnectionPlan[] }) => Promise<{
  ok: boolean;
  prepared?: number;
  rejected?: Array<{ hostId: string; error: string }>;
  error?: string;
} | undefined>;

export interface FleetPrepareDeps {
  getHosts: () => Host[];
  keys: SSHKey[];
  identities: Identity[];
  knownHosts: KnownHost[];
  proxyProfiles: ProxyProfile[];
  getGroupConfigs: () => GroupConfig[];
  terminalSettings?: Partial<Pick<TerminalSettings, 'keepaliveInterval' | 'keepaliveCountMax' | 'verifyHostKeys'>>;
  resolveEffectiveHost: (host: Host) => Host;
  /** Defaults to window.netcatty.fleetPrepare. */
  pushPlans?: FleetPrepareBridge;
  /** Persist a host key trusted on first use (Known Hosts). */
  addKnownHost?: (knownHost: KnownHost) => void;
}

type SelectorError = { ok: false; code: string; error: string; candidates?: FleetCandidate[] };
type SelectorResult = { ok: true; hosts: Host[]; warnings: string[] } | SelectorError;

function toList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((entry): entry is string => typeof entry === 'string').map((entry) => entry.trim()).filter(Boolean);
  }
  if (typeof value === 'string' && value.trim()) {
    const text = value.trim();
    if (text.startsWith('[')) {
      try {
        return toList(JSON.parse(text));
      } catch {
        // Fall back to comma splitting.
      }
    }
    return text.split(',').map((entry) => entry.trim()).filter(Boolean);
  }
  return [];
}

/** Accepts the controller's normalized selector or loose agent input. */
export function normalizeFleetSelector(raw: unknown): FleetSelector {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const selector: FleetSelector = {};
  const hosts = toList(source.hosts);
  const tags = toList(source.tags);
  const exclude = toList(source.exclude);
  if (hosts.length) selector.hosts = hosts;
  if (typeof source.group === 'string' && source.group.trim()) selector.group = source.group.trim();
  if (tags.length) selector.tags = tags;
  if (typeof source.query === 'string' && source.query.trim()) selector.query = source.query.trim();
  if (source.all === true || source.all === 'true') selector.all = true;
  if (exclude.length) selector.exclude = exclude;
  return selector;
}

export function isEmptyFleetSelector(selector: FleetSelector): boolean {
  return !selector.all && !selector.hosts?.length && !selector.group && !selector.tags?.length && !selector.query;
}

function candidateOf(host: Host): FleetCandidate {
  return { hostId: host.id, label: host.label || '', hostname: host.hostname || '' };
}

function describeCandidates(candidates: FleetCandidate[]): string {
  return candidates
    .slice(0, MAX_AMBIGUOUS_CANDIDATES)
    .map((candidate) => `${candidate.label || candidate.hostname} (${candidate.hostname}, id ${candidate.hostId})`)
    .join('; ');
}

/**
 * Resolve one host reference: id → exact label/hostname → case-insensitive
 * label/hostname → unique case-insensitive prefix. Several matches at the
 * first stage that matches is an ambiguity error with the candidates.
 */
export function resolveFleetHostRef(
  ref: string,
  hosts: readonly Host[],
): { ok: true; hosts: Host[] } | SelectorError {
  const needle = ref.trim();
  if (!needle) return { ok: false, code: 'SELECTOR_ERROR', error: 'Empty host reference.' };
  const byId = hosts.filter((host) => host.id === needle);
  if (byId.length) return { ok: true, hosts: byId };
  const lowered = needle.toLowerCase();
  const stages: Array<(host: Host) => boolean> = [
    (host) => host.label === needle || host.hostname === needle,
    (host) => (host.label || '').toLowerCase() === lowered || (host.hostname || '').toLowerCase() === lowered,
    (host) => (host.label || '').toLowerCase().startsWith(lowered) || (host.hostname || '').toLowerCase().startsWith(lowered),
  ];
  for (const matches of stages) {
    const found = hosts.filter(matches);
    if (found.length === 1) return { ok: true, hosts: found };
    if (found.length > 1) {
      const candidates = found.map(candidateOf);
      return {
        ok: false,
        code: 'AMBIGUOUS_HOST',
        error: `"${needle}" matches ${found.length} hosts: ${describeCandidates(candidates)}. Use a host id or a more specific name.`,
        candidates: candidates.slice(0, MAX_AMBIGUOUS_CANDIDATES),
      };
    }
  }
  const similar = hosts
    .filter((host) => (host.label || '').toLowerCase().includes(lowered) || (host.hostname || '').toLowerCase().includes(lowered))
    .map(candidateOf);
  return {
    ok: false,
    code: 'HOST_NOT_FOUND',
    error: similar.length
      ? `No vault host is named "${needle}". Similar: ${describeCandidates(similar)}.`
      : `No vault host is named "${needle}". Use fleet_hosts to list hosts.`,
    ...(similar.length ? { candidates: similar.slice(0, MAX_AMBIGUOUS_CANDIDATES) } : {}),
  };
}

function hostInGroup(host: Host, group: string): boolean {
  const hostGroup = typeof host.group === 'string' ? normalizeGroupTargetPath(host.group) : '';
  return hostGroup === group || hostGroup.startsWith(`${group}/`);
}

function hostHasTags(host: Host, tags: string[]): boolean {
  const hostTags = new Set((Array.isArray(host.tags) ? host.tags : []).map((tag) => String(tag).toLowerCase()));
  return tags.every((tag) => hostTags.has(tag.toLowerCase()));
}

function hostMatchesQuery(host: Host, terms: string[]): boolean {
  if (!terms.length) return true;
  const haystack = [host.label, host.hostname, host.username, host.group, ...(Array.isArray(host.tags) ? host.tags : [])]
    .filter((value): value is string => typeof value === 'string')
    .join('\n')
    .toLowerCase();
  return terms.every((term) => haystack.includes(term));
}

/**
 * Targets = explicitly named hosts ∪ hosts matching every given filter (group,
 * tags, query; `all` alone means every host), minus `exclude`. Saved vault
 * hosts only; effective (group-inherited) values are used for matching.
 */
export function resolveFleetSelector(
  selectorInput: FleetSelector,
  vaultHosts: readonly Host[],
  resolveEffectiveHost: (host: Host) => Host = (host) => host,
): SelectorResult {
  const selector = normalizeFleetSelector(selectorInput);
  const saved = vaultHosts.filter((host) => isSavedVaultHost(host));
  const effective = saved.map((host) => resolveEffectiveHost(host));
  const byId = new Map(effective.map((host) => [host.id, host]));
  const chosen = new Map<string, Host>();
  const warnings: string[] = [];

  for (const ref of selector.hosts ?? []) {
    const resolved = resolveFleetHostRef(ref, effective);
    if (isFailedResult(resolved)) return resolved;
    for (const host of resolved.hosts) chosen.set(host.id, host);
  }

  const group = selector.group ? normalizeGroupTargetPath(selector.group) : '';
  const tags = selector.tags ?? [];
  const terms = selector.query ? selector.query.toLowerCase().split(/\s+/).filter(Boolean) : [];
  if (group || tags.length || terms.length || selector.all) {
    for (const host of effective) {
      if (group && !hostInGroup(host, group)) continue;
      if (tags.length && !hostHasTags(host, tags)) continue;
      if (!hostMatchesQuery(host, terms)) continue;
      chosen.set(host.id, host);
    }
    if (group && !effective.some((host) => hostInGroup(host, group))) {
      warnings.push(`No hosts are in group "${group}" (group paths are case-sensitive).`);
    }
  }

  for (const ref of selector.exclude ?? []) {
    const resolved = resolveFleetHostRef(ref, effective);
    if (!isFailedResult(resolved)) {
      for (const host of resolved.hosts) chosen.delete(host.id);
    } else if (resolved.code === 'AMBIGUOUS_HOST') {
      // Excluding more is the safe reading of an ambiguous exclude.
      for (const candidate of resolved.candidates ?? []) chosen.delete(candidate.hostId);
      warnings.push(`exclude "${ref}" matched several hosts; all of them were excluded.`);
    } else {
      warnings.push(`exclude "${ref}" matched no host.`);
    }
  }

  // Preserve vault order for stable output.
  const ordered = effective.filter((host) => chosen.has(host.id)).map((host) => byId.get(host.id) as Host);
  return { ok: true, hosts: ordered, warnings };
}

export function summarizeFleetHost(host: Host): FleetHostSummary {
  return {
    hostId: host.id,
    label: host.label || '',
    hostname: host.hostname || '',
    username: host.username || '',
    port: host.port || 22,
    group: typeof host.group === 'string' ? host.group : '',
    tags: Array.isArray(host.tags) ? host.tags.filter((tag): tag is string => typeof tag === 'string') : [],
    os: resolveHostOs(host),
  };
}

function skip(host: Host, status: FleetSkipStatus, error: string): FleetSkippedHost {
  return { hostId: host.id, label: host.label || '', hostname: host.hostname || '', status, error };
}

/** Why a host cannot be driven headlessly over SSH exec, or null when it can. */
export function classifyFleetHost(host: Host): FleetSkippedHost | null {
  const protocol = host.protocol || 'ssh';
  if (protocol !== 'ssh') {
    return skip(host, 'unsupported', `Protocol "${protocol}" is not supported by fleet tools (SSH only).`);
  }
  if (hostRestrictsExtraSshChannels(host)) {
    return skip(host, 'unsupported', 'Network devices do not allow headless SSH exec channels.');
  }
  return null;
}

type BuiltPlans = { plans: FleetConnectionPlan[]; skipped: FleetSkippedHost[] };

export function buildFleetPlans(
  targets: readonly Host[],
  deps: FleetPrepareDeps,
  { sudo = false }: { sudo?: boolean } = {},
): BuiltPlans {
  const plans: FleetConnectionPlan[] = [];
  const skipped: FleetSkippedHost[] = [];
  const allHosts = deps.getHosts();
  const rawById = new Map(allHosts.map((host) => [host.id, host]));
  const groupConfigs = deps.getGroupConfigs();
  for (const host of targets) {
    // `host` is the effective (group-inherited) host; the plan builder resolves
    // inheritance itself, so it gets the saved host.
    const unsupported = classifyFleetHost(host);
    if (unsupported) {
      skipped.push(unsupported);
      continue;
    }
    const plan = buildHostConnectionTestPlan({
      host: rawById.get(host.id) ?? host,
      hosts: allHosts,
      keys: deps.keys,
      identities: deps.identities,
      knownHosts: effectiveKnownHosts(deps.knownHosts),
      groupConfigs,
      proxyProfiles: deps.proxyProfiles,
      terminalSettings: {
        verifyHostKeys: deps.terminalSettings?.verifyHostKeys ?? true,
        keepaliveInterval: deps.terminalSettings?.keepaliveInterval ?? 30,
        keepaliveCountMax: deps.terminalSettings?.keepaliveCountMax ?? 10,
      },
      sessionId: `fleet-${host.id}`,
      bootEpoch: 0,
    });
    if (isFailedResult(plan)) {
      skipped.push(skip(host, 'error', plan.error));
      continue;
    }
    if (plan.kind !== 'ssh') {
      skipped.push(skip(host, 'unsupported', 'Only SSH hosts are supported by fleet tools.'));
      continue;
    }
    if (plan.needsCredentialReentry) {
      skipped.push(skip(
        host,
        'auth_interactive_required',
        'Saved credentials cannot be decrypted on this device; connect once in a tab to re-enter them.',
      ));
      continue;
    }
    const sudoPassword = sudo
      ? resolveHostAutofillPassword({ host, keys: deps.keys, identities: deps.identities })
      : undefined;
    plans.push({
      hostId: host.id,
      label: host.label || host.hostname || host.id,
      options: {
        ...plan.options,
        singleChannelSsh: false,
        sshAuthReadyTimeoutMs: FLEET_AUTH_READY_TIMEOUT_MS,
        agentForwarding: host.agentForwarding,
      },
      // A sudo request always sends the key, empty when no password is saved, so
      // the worker replaces this host's sudo password instead of keeping a live one.
      ...(sudo ? { sudoPassword: sudoPassword || '' } : {}),
    });
  }
  return { plans, skipped };
}

function defaultPushPlans(): FleetPrepareBridge | undefined {
  try {
    const bridge = netcattyBridge.get() as { fleetPrepare?: FleetPrepareBridge } | undefined;
    return typeof bridge?.fleetPrepare === 'function' ? bridge.fleetPrepare.bind(bridge) : undefined;
  } catch {
    return undefined;
  }
}

/** Same fallback as Monitor: storage may hold Known Hosts before state settles. */
function effectiveKnownHosts(knownHosts: KnownHost[] | undefined): KnownHost[] {
  try {
    return getEffectiveKnownHosts(knownHosts) ?? [];
  } catch {
    return knownHosts ?? [];
  }
}

/** vault op `fleet.hosts`: preview targets (no plans, no secrets). */
export function handleFleetHostsOp(params: Record<string, unknown>, deps: FleetPrepareDeps): Record<string, unknown> {
  const selector = normalizeFleetSelector(params.selector);
  const limitRaw = Number(params.limit);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0
    ? Math.min(FLEET_MAX_HOSTS_PER_REQUEST, Math.floor(limitRaw))
    : FLEET_DEFAULT_HOSTS_LIMIT;
  const resolved = resolveFleetSelector(
    isEmptyFleetSelector(selector) ? { ...selector, all: true } : selector,
    deps.getHosts(),
    deps.resolveEffectiveHost,
  );
  if (isFailedResult(resolved)) return resolved;
  const eligible: FleetHostSummary[] = [];
  const skipped: FleetSkippedHost[] = [];
  for (const host of resolved.hosts) {
    const unsupported = classifyFleetHost(host);
    if (unsupported) skipped.push(unsupported);
    else eligible.push(summarizeFleetHost(host));
  }
  return {
    ok: true,
    total: resolved.hosts.length,
    eligible: eligible.length,
    hosts: eligible.slice(0, limit),
    ...(eligible.length > limit ? { truncated: true, moreHosts: eligible.length - limit } : {}),
    ...(skipped.length ? { skipped } : {}),
    ...(resolved.warnings.length ? { warnings: resolved.warnings } : {}),
  };
}

/** vault op `fleet.prepare`: resolve, build plans, push them to the worker. */
export async function handleFleetPrepareOp(
  params: Record<string, unknown>,
  deps: FleetPrepareDeps,
): Promise<Record<string, unknown>> {
  const selector = normalizeFleetSelector(params.selector);
  if (isEmptyFleetSelector(selector)) {
    return { ok: false, code: 'NO_SELECTOR', error: 'Choose targets with hosts, group, tags, query or all: true.' };
  }
  const resolved = resolveFleetSelector(selector, deps.getHosts(), deps.resolveEffectiveHost);
  if (isFailedResult(resolved)) return resolved;
  if (resolved.hosts.length === 0) {
    return {
      ok: false,
      code: 'NO_TARGETS',
      error: resolved.warnings[0] || 'No hosts matched the selector.',
    };
  }
  if (resolved.hosts.length > FLEET_MAX_HOSTS_PER_REQUEST) {
    return {
      ok: false,
      code: 'TOO_MANY_HOSTS',
      error: `The selector matched ${resolved.hosts.length} hosts; at most ${FLEET_MAX_HOSTS_PER_REQUEST} per request. Narrow it with group, tags or exclude.`,
    };
  }
  const { plans, skipped } = buildFleetPlans(resolved.hosts, deps, { sudo: params.sudo === true });
  const hostsById = new Map(resolved.hosts.map((host) => [host.id, host]));
  const preparedIds = new Set(plans.map((plan) => plan.hostId));
  if (plans.length > 0) {
    const pushPlans = deps.pushPlans ?? defaultPushPlans();
    if (!pushPlans) {
      return { ok: false, code: 'FLEET_UNAVAILABLE', error: 'Fleet connections are unavailable in this window.' };
    }
    let pushed: Awaited<ReturnType<FleetPrepareBridge>>;
    try {
      pushed = await pushPlans({ plans });
    } catch (error) {
      return { ok: false, code: 'FLEET_UNAVAILABLE', error: `Could not prepare fleet connections: ${error instanceof Error ? error.message : String(error)}` };
    }
    if (!pushed?.ok) {
      return { ok: false, code: 'FLEET_UNAVAILABLE', error: pushed?.error || 'Could not prepare fleet connections.' };
    }
    for (const rejected of pushed.rejected ?? []) {
      const host = hostsById.get(rejected.hostId);
      if (!host) continue;
      preparedIds.delete(rejected.hostId);
      skipped.push(skip(host, 'error', rejected.error || 'The fleet worker rejected this host.'));
    }
  }
  return {
    ok: true,
    hosts: resolved.hosts.filter((host) => preparedIds.has(host.id)).map(summarizeFleetHost),
    skipped,
    ...(resolved.warnings.length ? { warnings: resolved.warnings } : {}),
  };
}

type RecordedHostKey = { hostname?: unknown; port?: unknown; keyType?: unknown; fingerprint?: unknown; publicKey?: unknown };

/** vault op `fleet.recordHostKeys`: persist keys trusted on first use. */
export function handleFleetRecordHostKeysOp(
  params: Record<string, unknown>,
  deps: Pick<FleetPrepareDeps, 'knownHosts' | 'addKnownHost'>,
): Record<string, unknown> {
  if (typeof deps.addKnownHost !== 'function') {
    return { ok: false, error: 'Known Hosts are not writable in this window.' };
  }
  const entries = Array.isArray(params.hostKeys) ? params.hostKeys as RecordedHostKey[] : [];
  let recorded = 0;
  const existing = deps.knownHosts ?? [];
  for (const entry of entries.slice(0, 500)) {
    const hostname = typeof entry?.hostname === 'string' ? entry.hostname.trim() : '';
    const keyType = typeof entry?.keyType === 'string' ? entry.keyType.trim() : '';
    const fingerprint = typeof entry?.fingerprint === 'string' ? entry.fingerprint.trim() : '';
    const port = Number(entry?.port) || 22;
    if (!hostname || !keyType || !fingerprint) continue;
    const already = existing.some((known) => known.hostname === hostname
      && (known.port || 22) === port
      && known.keyType === keyType
      && known.fingerprint === fingerprint);
    if (already) continue;
    deps.addKnownHost(createKnownHostFromHostKeyInfo({
      hostname,
      port,
      keyType,
      fingerprint,
      ...(typeof entry.publicKey === 'string' && entry.publicKey ? { publicKey: entry.publicKey } : {}),
    }));
    recorded += 1;
  }
  return { ok: true, recorded };
}
