import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  STORAGE_KEY_AI_CATTY_FLEET_MODE,
  STORAGE_KEY_AI_EXTERNAL_MCP_FLEET_MODE,
} from '../../infrastructure/config/storageKeys';

type FleetSettingsModule = typeof import('./fleetSettings');

const require = createRequire(import.meta.url);
const mainPolicy = require('../../electron/bridges/fleet/fleetPolicy.cjs') as {
  DEFAULT_FLEET_COMMAND_BLOCKLIST: readonly string[];
  createFleetPolicyStore: (initial: Record<string, unknown>) => {
    getEffectivePermissionMode: (chatSessionId: string, globalMode: string) => string;
    isFleetEnabledForScope: (chatSessionId: string) => boolean;
  };
  EXTERNAL_MCP_CHAT_SESSION_ID: string;
};

const store = new Map<string, string>();
const pushed: unknown[] = [];
const events: string[] = [];
let failPush = false;
let storageBroken = false;

// Module-level imports read `window`/`localStorage` lazily, but install both first.
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  get() {
    if (storageBroken) throw new Error('storage disabled');
    return {
      getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
      setItem: (key: string, value: string) => { store.set(key, String(value)); },
      removeItem: (key: string) => { store.delete(key); },
      clear: () => { store.clear(); },
    };
  },
});
const windowTarget = new EventTarget() as EventTarget & { netcatty?: unknown };
windowTarget.netcatty = {
  aiMcpSetFleetPolicy: async (policy: unknown) => {
    if (failPush) throw new Error('main unavailable');
    pushed.push(policy);
    return { ok: true };
  },
};
Object.defineProperty(globalThis, 'window', { configurable: true, value: windowTarget });

let mod: FleetSettingsModule;

test.before(async () => {
  mod = await import('./fleetSettings');
  const { AI_STATE_CHANGED_EVENT } = await import('./aiStateEvents');
  windowTarget.addEventListener(AI_STATE_CHANGED_EVENT, (event) => {
    events.push((event as CustomEvent<{ key: string }>).detail.key);
  });
});

test.beforeEach(() => {
  store.clear();
  pushed.length = 0;
  events.length = 0;
  failPush = false;
  storageBroken = false;
});

test('defaults enable fleet mode, keep External MCP inheriting, and use the catastrophic-only blocklist', () => {
  assert.deepEqual(mod.readFleetPolicy(), {
    externalPermissionMode: 'inherit',
    externalFleetMode: true,
    cattyFleetMode: true,
    fleetCommandBlocklist: [...mainPolicy.DEFAULT_FLEET_COMMAND_BLOCKLIST],
  });
  assert.deepEqual([...mod.DEFAULT_FLEET_COMMAND_BLOCKLIST], [...mainPolicy.DEFAULT_FLEET_COMMAND_BLOCKLIST]);
});

test('unavailable storage falls back to the defaults', () => {
  storageBroken = true;
  const policy = mod.readFleetPolicy();
  assert.equal(policy.externalFleetMode, true);
  assert.equal(policy.cattyFleetMode, true);
  assert.equal(policy.externalPermissionMode, 'inherit');
  assert.ok(policy.fleetCommandBlocklist.length > 0);
});

test('blocklist normalization trims, dedupes and drops non-strings and broken patterns', () => {
  assert.deepEqual(
    mod.normalizeFleetCommandBlocklist([' mkfs\\. ', 'mkfs\\.', '', 42, '(unclosed', 'x'.repeat(1001), 'reboot-now']),
    ['mkfs\\.', 'reboot-now'],
  );
  assert.deepEqual(mod.normalizeFleetCommandBlocklist('not a list'), [...mod.DEFAULT_FLEET_COMMAND_BLOCKLIST]);
  assert.deepEqual(mod.normalizeFleetCommandBlocklist([]), [], 'an emptied list stays empty');
  assert.equal(mod.validateFleetBlocklistPattern('  '), 'Pattern is empty');
  assert.equal(mod.validateFleetBlocklistPattern('x'.repeat(1001)), 'Pattern is too long');
  assert.match(mod.validateFleetBlocklistPattern('[a-') ?? '', /./);
  assert.equal(mod.validateFleetBlocklistPattern('dd\\s+.*of=/dev/'), null);
  assert.equal(mod.normalizeExternalMcpPermissionMode('bogus'), 'inherit');
});

test('the settings display mirrors the main-process effective External MCP mode', () => {
  for (const externalPermissionMode of mod.EXTERNAL_MCP_PERMISSION_MODES) {
    for (const externalFleetMode of [false, true]) {
      for (const globalMode of ['observer', 'confirm', 'auto'] as const) {
        const main = mainPolicy
          .createFleetPolicyStore({ externalPermissionMode, externalFleetMode })
          .getEffectivePermissionMode(mainPolicy.EXTERNAL_MCP_CHAT_SESSION_ID, globalMode);
        assert.equal(
          mod.resolveEffectiveExternalPermissionMode({ externalPermissionMode, externalFleetMode }, globalMode),
          main,
          `${externalPermissionMode}/${externalFleetMode}/${globalMode}`,
        );
      }
    }
  }
});

test('every write stores the value, notifies, and pushes the full policy to main', async () => {
  mod.writeExternalMcpFleetMode(true);
  assert.equal(await mod.whenFleetPolicyPushed(), true);
  mod.writeExternalMcpPermissionMode('auto');
  mod.writeCattyFleetMode(true);
  assert.deepEqual(mod.writeFleetCommandBlocklist([' a+ ', 'a+', '(']), ['a+']);
  assert.equal(await mod.whenFleetPolicyPushed(), true);

  assert.deepEqual(mod.readFleetPolicy(), {
    externalPermissionMode: 'auto',
    externalFleetMode: true,
    cattyFleetMode: true,
    fleetCommandBlocklist: ['a+'],
  });
  assert.equal(pushed.length, 4);
  assert.deepEqual(pushed[3], mod.readFleetPolicy());
  assert.equal(events.length, 4);
  assert.ok(events.every((key) => mod.FLEET_SETTINGS_STORAGE_KEYS.has(key)));

  assert.deepEqual(mod.resetFleetCommandBlocklist(), [...mod.DEFAULT_FLEET_COMMAND_BLOCKLIST]);
  assert.deepEqual(mod.readFleetCommandBlocklist(), [...mod.DEFAULT_FLEET_COMMAND_BLOCKLIST]);
});

test('a failed push is reported, not thrown', async () => {
  failPush = true;
  mod.writeCattyFleetMode(true);
  assert.equal(await mod.whenFleetPolicyPushed(), false);
  assert.equal(mod.readCattyFleetMode(), true, 'the setting is still saved locally');
  assert.equal(await mod.pushFleetPolicy({}), false, 'an older preload without the API reports nothing pushed');
  const received: unknown[] = [];
  assert.equal(await mod.pushFleetPolicy({ aiMcpSetFleetPolicy: (policy) => { received.push(policy); } }), true);
  assert.deepEqual(received, [mod.readFleetPolicy()]);
});

test('only an explicit toggle-off disables Fleet Mode, and main applies it', async () => {
  mod.writeExternalMcpFleetMode(false);
  mod.writeCattyFleetMode(false);
  assert.equal(await mod.whenFleetPolicyPushed(), true);
  assert.equal(store.get(STORAGE_KEY_AI_EXTERNAL_MCP_FLEET_MODE), 'false');
  assert.equal(store.get(STORAGE_KEY_AI_CATTY_FLEET_MODE), 'false');
  assert.equal(mod.readExternalMcpFleetMode(), false);
  assert.equal(mod.readCattyFleetMode(), false);

  const lastPush = pushed.at(-1) as Record<string, unknown>;
  assert.equal(lastPush.externalFleetMode, false);
  assert.equal(lastPush.cattyFleetMode, false);
  const main = mainPolicy.createFleetPolicyStore(lastPush);
  assert.equal(main.isFleetEnabledForScope(mainPolicy.EXTERNAL_MCP_CHAT_SESSION_ID), false);
  assert.equal(main.isFleetEnabledForScope('chat-1'), false);
  assert.equal(main.getEffectivePermissionMode(mainPolicy.EXTERNAL_MCP_CHAT_SESSION_ID, 'confirm'), 'confirm');

  mod.writeCattyFleetMode(true);
  assert.equal(mod.readCattyFleetMode(), true, 'turning it back on is honoured');
  store.set(STORAGE_KEY_AI_CATTY_FLEET_MODE, 'garbage');
  store.set(STORAGE_KEY_AI_EXTERNAL_MCP_FLEET_MODE, '');
  assert.equal(mod.readCattyFleetMode(), true, 'an unreadable value keeps the default');
  assert.equal(mod.readExternalMcpFleetMode(), true, 'an unreadable value keeps the default');
});
