import assert from 'node:assert/strict';
import test from 'node:test';

import { ENCRYPTED_CREDENTIAL_PLACEHOLDER } from '../../domain/credentialsTestFixtures';
import type { Host, KnownHost } from '../../domain/models';
import { isFailedResult } from '../../lib/resultNarrowing';
import {
  FLEET_MAX_HOSTS_PER_REQUEST,
  buildFleetPlans,
  classifyFleetHost,
  handleFleetHostsOp,
  handleFleetPrepareOp,
  handleFleetRecordHostKeysOp,
  normalizeFleetSelector,
  resolveFleetHostRef,
  resolveFleetSelector,
  type FleetConnectionPlan,
  type FleetPrepareDeps,
} from './fleetPrepare';
import {
  handleVaultAgentOp,
  shouldBypassVaultAgentSerialization,
  type VaultAgentApiDeps,
} from './vaultAgentBridgeClient';

/** Loose view of an op result for assertions; the shape depends on the op and outcome. */
type FleetOpResult = {
  ok?: boolean;
  code?: string;
  error?: string;
  total?: number;
  eligible?: number;
  truncated?: boolean;
  moreHosts?: number;
  hosts: Array<Record<string, unknown> & { hostId: string }>;
  skipped: Array<{ hostId: string; label?: string; hostname?: string; status: string; error?: string }>;
};

const SECRET_VALUES = ['pw-web-1', 'pw-web-2', 'pw-db', 'PRIVATE KEY MATERIAL', 'key-passphrase', 'totp-seed', 'telnet-pw'];

function host(overrides: Partial<Host> & { id: string }): Host {
  return {
    label: overrides.id,
    hostname: `${overrides.id}.example.test`,
    port: 22,
    username: 'ops',
    tags: [],
    os: 'linux',
    protocol: 'ssh',
    authMethod: 'password',
    ...overrides,
  } as Host;
}

function vault(): Host[] {
  return [
    host({ id: 'h-web-1', label: 'web-1', hostname: '10.0.0.1', group: 'prod/web', tags: ['nginx', 'Blue'], password: 'pw-web-1' }),
    host({ id: 'h-web-2', label: 'web-2', hostname: '10.0.0.2', group: 'prod/web', tags: ['nginx'], password: 'pw-web-2' }),
    host({ id: 'h-db', label: 'db-primary', hostname: 'db.internal', group: 'prod/db', tags: ['postgres'], password: 'pw-db', totp: { uri: 'otpauth://totp/db?secret=totp-seed' } }),
    host({ id: 'h-stage', label: 'Staging', hostname: 'stage.internal', group: 'staging', password: 'pw-stage' }),
    host({ id: 'h-telnet', label: 'old-switch', hostname: '10.9.9.9', protocol: 'telnet', telnetPassword: 'telnet-pw' } as Partial<Host> & { id: string }),
    host({ id: 'h-router', label: 'edge-router', hostname: '10.9.9.1', deviceType: 'network' } as Partial<Host> & { id: string }),
    host({ id: 'h-ephemeral', label: 'deep-link', hostname: 'tmp.example', ephemeral: true } as Partial<Host> & { id: string }),
  ];
}

function deps(overrides: Partial<FleetPrepareDeps> = {}) {
  const pushed: Array<{ plans: FleetConnectionPlan[] }> = [];
  const hosts = vault();
  const base: FleetPrepareDeps = {
    getHosts: () => hosts,
    keys: [{
      id: 'key-1',
      label: 'id_ed25519',
      type: 'ED25519',
      privateKey: 'PRIVATE KEY MATERIAL',
      passphrase: 'key-passphrase',
      source: 'generated',
      category: 'key',
      created: 1,
    } as FleetPrepareDeps['keys'][number]],
    identities: [],
    knownHosts: [],
    proxyProfiles: [],
    getGroupConfigs: () => [],
    resolveEffectiveHost: (entry) => entry,
    pushPlans: async (payload) => {
      pushed.push(payload);
      return { ok: true, prepared: payload.plans.length, rejected: [] };
    },
    ...overrides,
  };
  return { deps: base, pushed };
}

function assertNoSecrets(value: unknown, label: string) {
  const text = JSON.stringify(value);
  for (const secret of SECRET_VALUES) {
    assert.equal(text.includes(secret), false, `${label} leaked ${secret}`);
  }
  for (const key of ['"password"', '"privateKey"', '"passphrase"', '"totp"', '"telnetPassword"', '"sudoPassword"', '"options"']) {
    assert.equal(text.includes(key), false, `${label} contains ${key}`);
  }
}

test('selector input accepts native arrays, JSON strings and comma lists', () => {
  assert.deepEqual(normalizeFleetSelector({ hosts: '["a","b"]', tags: 'x, y', all: 'true', exclude: ['c'], group: ' g ', query: '' }), {
    hosts: ['a', 'b'],
    tags: ['x', 'y'],
    all: true,
    exclude: ['c'],
    group: 'g',
  });
  assert.deepEqual(normalizeFleetSelector('nonsense'), {});
  assert.deepEqual(normalizeFleetSelector({ all: 'yes' }), {});
});

test('host references resolve by id, exact, case-insensitive, then unique prefix', () => {
  const hosts = vault();
  const ids = (ref: string) => {
    const result = resolveFleetHostRef(ref, hosts);
    return isFailedResult(result) ? result.code : result.hosts.map((entry) => entry.id);
  };
  assert.deepEqual(ids('h-db'), ['h-db']);
  assert.deepEqual(ids('web-1'), ['h-web-1']);
  assert.deepEqual(ids('db.internal'), ['h-db']);
  assert.deepEqual(ids('STAGING'), ['h-stage']);
  assert.deepEqual(ids('db-pri'), ['h-db']);
  assert.equal(ids('web'), 'AMBIGUOUS_HOST');
  assert.equal(ids('nothing-like-it'), 'HOST_NOT_FOUND');

  const ambiguous = resolveFleetHostRef('web', hosts);
  assert.equal(ambiguous.ok, false);
  if (!ambiguous.ok) {
    assert.deepEqual(ambiguous.candidates?.map((candidate) => candidate.hostId), ['h-web-1', 'h-web-2']);
    assert.match(ambiguous.error, /matches 2 hosts/);
  }
  const similar = resolveFleetHostRef('internal', hosts);
  assert.equal(similar.ok, false);
  if (!similar.ok) {
    assert.equal(similar.code, 'HOST_NOT_FOUND');
    assert.match(similar.error, /Similar:/);
  }
  const duplicateLabels = [host({ id: 'a', label: 'twin' }), host({ id: 'b', label: 'twin' })];
  const twin = resolveFleetHostRef('twin', duplicateLabels);
  assert.equal(isFailedResult(twin) ? twin.code : 'ok', 'AMBIGUOUS_HOST', 'exact-name duplicates are ambiguous, not merged');
});

test('selectors union explicit hosts with filters, subtract excludes and keep vault order', () => {
  const hosts = vault();
  const ids = (selector: Parameters<typeof resolveFleetSelector>[0]) => {
    const result = resolveFleetSelector(selector, hosts);
    assert.equal(result.ok, true);
    return isFailedResult(result) ? [] : result.hosts.map((entry) => entry.id);
  };
  assert.deepEqual(ids({ group: 'prod' }), ['h-web-1', 'h-web-2', 'h-db'], 'group includes subgroups');
  assert.deepEqual(ids({ group: 'prod/web', tags: ['blue'] }), ['h-web-1'], 'filters combine with AND, tags ignore case');
  assert.deepEqual(ids({ query: 'internal db' }), ['h-db']);
  assert.deepEqual(ids({ hosts: ['Staging'], tags: ['postgres'] }), ['h-db', 'h-stage'], 'explicit hosts are added to filter matches');
  assert.deepEqual(ids({ all: true, exclude: ['web-2', 'old-switch'] }), ['h-web-1', 'h-db', 'h-stage', 'h-router']);
  assert.equal(ids({ all: true }).includes('h-ephemeral'), false, 'ephemeral deep-link hosts are never targeted');

  const excludeAmbiguous = resolveFleetSelector({ group: 'prod', exclude: ['web', 'ghost'] }, hosts);
  assert.equal(excludeAmbiguous.ok, true);
  if (excludeAmbiguous.ok) {
    assert.deepEqual(excludeAmbiguous.hosts.map((entry) => entry.id), ['h-db'], 'an ambiguous exclude removes every candidate');
    assert.equal(excludeAmbiguous.warnings.length, 2);
  }
  const missingGroup = resolveFleetSelector({ group: 'Prod' }, hosts);
  assert.equal(missingGroup.ok && missingGroup.warnings[0].includes('case-sensitive'), true);
  const badRef = resolveFleetSelector({ hosts: ['web'] }, hosts);
  assert.equal(isFailedResult(badRef) ? badRef.code : 'ok', 'AMBIGUOUS_HOST');
});

test('effective (group-inherited) values are used for matching', () => {
  const hosts = [host({ id: 'x', label: 'x', group: 'edge' })];
  const result = resolveFleetSelector({ tags: ['inherited'] }, hosts, (entry) => ({ ...entry, tags: ['inherited'] }));
  assert.equal(result.ok && result.hosts.length, 1);
});

test('non-SSH protocols and network devices are reported as unsupported', () => {
  const [, , , , telnet, router, , ] = vault();
  assert.equal(classifyFleetHost(telnet)?.status, 'unsupported');
  assert.match(classifyFleetHost(telnet)?.error ?? '', /telnet/);
  assert.equal(classifyFleetHost(router)?.status, 'unsupported');
  assert.equal(classifyFleetHost(vault()[0]), null);
});

test('fleet.hosts previews targets without any secret fields', () => {
  const { deps: d } = deps();
  const result = handleFleetHostsOp({ selector: {} }, d) as FleetOpResult;
  assert.equal(result.ok, true);
  assert.equal(result.total, 6, 'empty selector previews every saved host');
  assert.equal(result.eligible, 4);
  assert.deepEqual(result.skipped.map((entry: { hostId: string }) => entry.hostId), ['h-telnet', 'h-router']);
  assert.deepEqual(Object.keys(result.hosts[0]).sort(), ['group', 'hostId', 'hostname', 'label', 'os', 'port', 'tags', 'username']);
  assertNoSecrets(result, 'fleet.hosts');

  const limited = handleFleetHostsOp({ selector: { all: true }, limit: 2 }, d) as FleetOpResult;
  assert.equal(limited.hosts.length, 2);
  assert.equal(limited.truncated, true);
  assert.equal(limited.moreHosts, 2);
  const ambiguous = handleFleetHostsOp({ selector: { hosts: ['web'] } }, d) as FleetOpResult;
  assert.equal(ambiguous.code, 'AMBIGUOUS_HOST');
});

test('fleet.prepare pushes plans to the worker and returns only summaries', async () => {
  const { deps: d, pushed } = deps();
  const result = await handleFleetPrepareOp({ selector: { group: 'prod', hosts: ['old-switch'] }, sudo: true }, d) as FleetOpResult;
  assert.equal(result.ok, true);
  assert.deepEqual(result.hosts.map((entry: { hostId: string }) => entry.hostId), ['h-web-1', 'h-web-2', 'h-db']);
  assert.deepEqual(result.skipped.map((entry: { hostId: string; status: string }) => [entry.hostId, entry.status]), [['h-telnet', 'unsupported']]);
  assertNoSecrets(result, 'fleet.prepare');

  assert.equal(pushed.length, 1);
  const plans = pushed[0].plans;
  assert.deepEqual(plans.map((plan) => plan.hostId), ['h-web-1', 'h-web-2', 'h-db']);
  const web1 = plans[0];
  assert.equal(web1.options.hostname, '10.0.0.1');
  assert.equal(web1.options.username, 'ops');
  assert.equal(web1.options.password, 'pw-web-1');
  assert.equal(web1.options.singleChannelSsh, false);
  assert.equal(web1.options.sshAuthReadyTimeoutMs, 60_000);
  assert.equal(web1.sudoPassword, 'pw-web-1', 'sudo uses the stored login password');

  const { deps: noSudo, pushed: noSudoPushed } = deps();
  await handleFleetPrepareOp({ selector: { hosts: ['web-1'] } }, noSudo);
  assert.equal(noSudoPushed[0].plans[0].sudoPassword, undefined, 'no sudo password unless sudo was requested');
  assert.equal('sudoPassword' in noSudoPushed[0].plans[0], false, 'a plain plan leaves the worker\'s sudo password alone');
});

test('a sudo request always carries the sudo password key so the worker replaces an older one', () => {
  const agentOnly = host({ id: 'h-agent', label: 'agent-only', hostname: '10.0.0.9' });
  const { deps: d } = deps({ getHosts: () => [agentOnly] });
  const { plans } = buildFleetPlans([agentOnly], d, { sudo: true });
  assert.equal(plans.length, 1);
  assert.equal(plans[0].sudoPassword, '', 'nothing saved: an explicit empty password, not a missing key');
});

test('fleet.prepare reports selector problems and caps the target count', async () => {
  const { deps: d, pushed } = deps();
  assert.equal((await handleFleetPrepareOp({ selector: {} }, d)).code, 'NO_SELECTOR');
  const none = await handleFleetPrepareOp({ selector: { group: 'nowhere' } }, d) as FleetOpResult;
  assert.equal(none.code, 'NO_TARGETS');
  assert.match(none.error, /No hosts are in group/);
  assert.equal((await handleFleetPrepareOp({ selector: { hosts: ['web'] } }, d)).code, 'AMBIGUOUS_HOST');

  const many = Array.from({ length: FLEET_MAX_HOSTS_PER_REQUEST + 1 }, (_, i) => host({ id: `m${i}`, password: 'x' }));
  const tooMany = await handleFleetPrepareOp({ selector: { all: true } }, { ...d, getHosts: () => many });
  assert.equal(tooMany.code, 'TOO_MANY_HOSTS');
  assert.equal(pushed.length, 0);

  const onlyUnsupported = await handleFleetPrepareOp({ selector: { hosts: ['old-switch'] } }, d) as FleetOpResult;
  assert.equal(onlyUnsupported.ok, true);
  assert.deepEqual(onlyUnsupported.hosts, []);
  assert.equal(pushed.length, 0, 'nothing to push when every host is skipped');
});

test('hosts needing credential re-entry are skipped as auth_interactive_required', async () => {
  const locked = [host({ id: 'locked', label: 'locked', password: ENCRYPTED_CREDENTIAL_PLACEHOLDER })];
  const { deps: d, pushed } = deps({ getHosts: () => locked });
  const result = await handleFleetPrepareOp({ selector: { all: true } }, d) as FleetOpResult;
  assert.equal(result.ok, true);
  assert.deepEqual(result.skipped.map((entry: { status: string }) => entry.status), ['auth_interactive_required']);
  assert.equal(pushed.length, 0);
  const built = buildFleetPlans(locked, d);
  assert.equal(built.plans.length, 0);
});

test('worker rejections and bridge failures are surfaced', async () => {
  const rejecting = deps({
    pushPlans: async (payload) => ({ ok: true, prepared: payload.plans.length - 1, rejected: [{ hostId: 'h-web-2', error: 'Invalid connection plan.' }] }),
  });
  const result = await handleFleetPrepareOp({ selector: { group: 'prod/web' } }, rejecting.deps) as FleetOpResult;
  assert.deepEqual(result.hosts.map((entry: { hostId: string }) => entry.hostId), ['h-web-1']);
  assert.deepEqual(result.skipped, [{ hostId: 'h-web-2', label: 'web-2', hostname: '10.0.0.2', status: 'error', error: 'Invalid connection plan.' }]);

  const failing = deps({ pushPlans: async () => ({ ok: false, error: 'worker down' }) });
  assert.deepEqual(await handleFleetPrepareOp({ selector: { all: true } }, failing.deps), { ok: false, code: 'FLEET_UNAVAILABLE', error: 'worker down' });
  const throwing = deps({ pushPlans: async () => { throw new Error('ipc closed'); } });
  const thrown = await handleFleetPrepareOp({ selector: { all: true } }, throwing.deps);
  assert.equal(thrown.code, 'FLEET_UNAVAILABLE');
  assert.match(String(thrown.error), /ipc closed/);
  const missing = deps({ pushPlans: undefined });
  assert.equal((await handleFleetPrepareOp({ selector: { all: true } }, missing.deps)).code, 'FLEET_UNAVAILABLE');
});

test('host keys trusted on first use are recorded once', () => {
  const added: KnownHost[] = [];
  const existing = [{ id: 'k', hostname: 'a.example', port: 22, keyType: 'ssh-ed25519', fingerprint: 'SHA256:old' } as KnownHost];
  const result = handleFleetRecordHostKeysOp({
    hostKeys: [
      { hostname: 'a.example', port: 22, keyType: 'ssh-ed25519', fingerprint: 'SHA256:old' },
      { hostname: 'b.example', port: 2222, keyType: 'ssh-ed25519', fingerprint: 'SHA256:new', publicKey: 'AAAA' },
      { hostname: '', keyType: 'x', fingerprint: 'y' },
      null,
    ],
  }, { knownHosts: existing, addKnownHost: (entry) => added.push(entry) });
  assert.deepEqual(result, { ok: true, recorded: 1 });
  assert.equal(added[0].hostname, 'b.example');
  assert.equal(added[0].port, 2222);
  assert.equal(added[0].fingerprint, 'SHA256:new');
  assert.equal(handleFleetRecordHostKeysOp({ hostKeys: [] }, { knownHosts: [] }).ok, false);
});

test('vault agent routes fleet ops, never returns plans, and runs them in parallel', async () => {
  const { deps: d, pushed } = deps();
  const added: KnownHost[] = [];
  const agentDeps = {
    getHosts: d.getHosts,
    keys: d.keys,
    identities: d.identities,
    knownHosts: d.knownHosts,
    proxyProfiles: d.proxyProfiles,
    getGroupConfigs: d.getGroupConfigs,
    resolveEffectiveHost: d.resolveEffectiveHost,
    fleetPrepare: d.pushPlans,
    addKnownHost: (entry: KnownHost) => added.push(entry),
  } as unknown as VaultAgentApiDeps;
  const prepared = await handleVaultAgentOp('fleet.prepare', { selector: { tags: ['nginx'] }, sudo: true }, agentDeps);
  assert.equal(prepared.ok, true);
  assertNoSecrets(prepared, 'vault agent fleet.prepare');
  assert.equal(pushed[0].plans.length, 2);
  const preview = await handleVaultAgentOp('fleet.hosts', { selector: { all: true } }, agentDeps);
  assertNoSecrets(preview, 'vault agent fleet.hosts');
  const recorded = await handleVaultAgentOp('fleet.recordHostKeys', { hostKeys: [{ hostname: 'n', keyType: 'ssh-rsa', fingerprint: 'f' }] }, agentDeps);
  assert.deepEqual(recorded, { ok: true, recorded: 1 });
  assert.equal(shouldBypassVaultAgentSerialization('fleet.prepare', {}), true);
  assert.equal(shouldBypassVaultAgentSerialization('fleet.hosts', {}), true);
  assert.equal(shouldBypassVaultAgentSerialization('fleet.recordHostKeys', {}), false, 'Known Hosts writes stay serialized');
});
