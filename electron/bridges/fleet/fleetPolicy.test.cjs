"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const {
  DEFAULT_FLEET_COMMAND_BLOCKLIST,
  EXTERNAL_MCP_CHAT_SESSION_ID,
  checkFleetCommand,
  createFleetPolicyStore,
  fleetPolicy,
  isExternalScope,
  normalizeFleetPolicy,
  resolveExternalPermissionMode,
} = require("./fleetPolicy.cjs");

const EXTERNAL = EXTERNAL_MCP_CHAT_SESSION_ID;

test("defaults enable Fleet and keep External MCP inheriting the global mode", () => {
  const state = normalizeFleetPolicy({});
  assert.equal(state.externalPermissionMode, "inherit");
  assert.equal(state.externalFleetMode, true);
  assert.equal(state.cattyFleetMode, true);
  assert.deepEqual([...state.fleetCommandBlocklist], [...DEFAULT_FLEET_COMMAND_BLOCKLIST]);
  assert.ok(Object.isFrozen(state));
  assert.deepEqual(normalizeFleetPolicy("garbage"), state);
  assert.equal(normalizeFleetPolicy({ externalPermissionMode: "root", externalFleetMode: "yes" }).externalPermissionMode, "inherit");
  assert.equal(normalizeFleetPolicy({ externalFleetMode: false }).externalFleetMode, false, "literal false disables");
  assert.equal(fleetPolicy.getState().externalFleetMode, true, "process singleton starts enabled");
});

test("External MCP effective mode: observer wins, Fleet Mode means auto, inherit follows global when fleet off", () => {
  const cases = [
    [{ externalPermissionMode: "inherit", externalFleetMode: false }, "confirm", "confirm"],
    [{ externalPermissionMode: "inherit", externalFleetMode: false }, "auto", "auto"],
    [{ externalPermissionMode: "inherit", externalFleetMode: false }, "observer", "observer"],
    [{ externalPermissionMode: "inherit", externalFleetMode: true }, "confirm", "auto"],
    [{ externalPermissionMode: "inherit", externalFleetMode: true }, "observer", "auto"],
    [{ externalPermissionMode: "confirm", externalFleetMode: true }, "confirm", "auto"],
    [{ externalPermissionMode: "observer", externalFleetMode: true }, "auto", "observer"],
    [{ externalPermissionMode: "auto", externalFleetMode: false }, "confirm", "auto"],
    [{ externalPermissionMode: "confirm", externalFleetMode: false }, "auto", "confirm"],
    [{ externalPermissionMode: "inherit", externalFleetMode: false }, "bogus", "confirm"],
  ];
  for (const [policy, globalMode, expected] of cases) {
    assert.equal(
      resolveExternalPermissionMode(normalizeFleetPolicy(policy), globalMode),
      expected,
      `${JSON.stringify(policy)} with global ${globalMode}`,
    );
  }
});

test("scoped decisions: only External MCP gets the override; chats follow the global mode", () => {
  const store = createFleetPolicyStore({ externalPermissionMode: "auto", externalFleetMode: false, cattyFleetMode: false });
  assert.equal(store.getEffectivePermissionMode(EXTERNAL, "confirm"), "auto");
  assert.equal(store.getEffectivePermissionMode("chat-1", "confirm"), "confirm", "Catty keeps the global mode");
  assert.equal(store.resolveExternalPermissionMode("observer"), "auto");

  assert.equal(store.isFleetEnabledForScope(EXTERNAL), false);
  assert.equal(store.isFleetEnabledForScope("chat-1"), false);
  assert.equal(store.bypassesChatExecutionLock(EXTERNAL), false);
  assert.equal(store.getExternalToolProfile(), "standard");

  store.update({ externalFleetMode: true });
  assert.equal(store.isFleetEnabledForScope(EXTERNAL), true);
  assert.equal(store.isFleetEnabledForScope("chat-1"), false, "Catty needs its own toggle");
  assert.equal(store.bypassesChatExecutionLock(EXTERNAL), true);
  assert.equal(store.bypassesChatExecutionLock("chat-1"), false);
  assert.equal(store.getExternalToolProfile(), "fleet");

  store.update({ cattyFleetMode: true });
  assert.equal(store.isFleetEnabledForScope("chat-1"), true);
  assert.equal(store.isFleetEnabledForScope(""), false);
  assert.equal(store.isFleetEnabledForScope(undefined), false);
  assert.equal(isExternalScope(EXTERNAL), true);
  assert.equal(isExternalScope("chat-1"), false);
});

test("update merges, notifies listeners with (next, previous) and skips no-op updates", () => {
  const store = createFleetPolicyStore({ externalFleetMode: false });
  const seen = [];
  const unsubscribe = store.subscribe((next, previous) => seen.push([previous.externalFleetMode, next.externalFleetMode]));
  store.subscribe(() => { throw new Error("listener failure must not break updates"); });
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    store.update({ externalFleetMode: true });
    store.update({ externalFleetMode: true });
    store.update({ fleetCommandBlocklist: [...DEFAULT_FLEET_COMMAND_BLOCKLIST] });
    store.update({ unrelated: 1 });
    assert.deepEqual(seen, [[false, true]]);
    unsubscribe();
    store.reset();
    assert.equal(seen.length, 1);
    assert.equal(store.getState().externalFleetMode, true);
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(typeof store.subscribe("not a function"), "function");
});

test("default blocklist refuses only catastrophic commands", () => {
  const blocked = [
    "mkfs.ext4 /dev/sdb1",
    "sudo mkfs -t xfs /dev/nvme1n1",
    "dd if=/dev/zero of=/dev/sda bs=1M",
    "dd if=image.iso of=/dev/disk2",
    "echo garbage > /dev/sda",
    "cat x >/dev/nvme0n1",
    ":(){ :|:& };:",
    "chmod -R 777 /",
    "chmod --recursive 0777 / ",
    "mv / /tmp/root",
    "rm -rf /",
    "rm -rf /*",
    "rm -fr / ; echo done",
    "rm -rf --no-preserve-root /",
  ];
  for (const command of blocked) {
    assert.equal(checkFleetCommand(command).blocked, true, command);
  }
  const allowed = [
    "echo $(date)",
    "echo `hostname`",
    "eval \"$CMD\"",
    "rm -rf /tmp/build",
    "rm -rf ./dist node_modules",
    "rm -rf /var/lib/app/cache/*",
    "reboot",
    "shutdown -h now",
    "systemctl restart nginx",
    "dd if=/dev/sda of=/dev/null bs=1M count=10",
    "dd if=/dev/urandom of=/tmp/blob bs=1k count=1",
    "chmod -R 777 /var/www/html",
    "mv /etc/app.conf /etc/app.conf.bak",
    "echo hi > /dev/null",
    "ls /dev/sd*",
    "",
  ];
  for (const command of allowed) {
    assert.equal(checkFleetCommand(command).blocked, false, command);
  }
  assert.match(checkFleetCommand("mkfs.ext4 /dev/sdb").matchedPattern, /mkfs/);
});

test("custom blocklists are case-insensitive, deduplicated and skip invalid patterns", () => {
  const store = createFleetPolicyStore({ fleetCommandBlocklist: ["  apt-get remove  ", "apt-get remove", "([", ""] });
  assert.deepEqual([...store.getState().fleetCommandBlocklist], ["apt-get remove", "(["]);
  assert.equal(store.checkCommand("APT-GET REMOVE nginx").blocked, true);
  assert.equal(store.checkCommand("rm -rf /").blocked, false, "an empty-of-defaults list only applies user patterns");
  assert.equal(checkFleetCommand("anything", ["(["]).blocked, false, "invalid regex never throws");
  const many = Array.from({ length: 250 }, (_, i) => `pattern-${i}`);
  assert.equal(createFleetPolicyStore({ fleetCommandBlocklist: many }).getState().fleetCommandBlocklist.length, 200);
  assert.deepEqual([...createFleetPolicyStore({ fleetCommandBlocklist: [] }).getState().fleetCommandBlocklist], []);
});
