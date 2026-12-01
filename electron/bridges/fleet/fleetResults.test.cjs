"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const {
  DEFAULT_MAX_RESPONSE_CHARS,
  FLEET_STATUS,
  classifyDialError,
  groupFleetResults,
  hostDisplayNames,
  isFinalStatus,
  normalizeTailLines,
} = require("./fleetResults.cjs");

test("dial errors map to fleet statuses with flags taking precedence", () => {
  const refused = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
  assert.equal(classifyDialError(refused).status, FLEET_STATUS.UNREACHABLE);
  assert.equal(classifyDialError(refused, { cancelled: true }).status, FLEET_STATUS.CANCELLED);
  assert.equal(classifyDialError(new Error("x"), { hostKeyChanged: true }).status, FLEET_STATUS.HOST_KEY_CHANGED);
  assert.equal(
    classifyDialError(new Error("All configured authentication methods failed"), { interactiveRequired: true }).status,
    FLEET_STATUS.AUTH_INTERACTIVE_REQUIRED,
  );
  assert.equal(classifyDialError(new Error("All configured authentication methods failed")).status, FLEET_STATUS.AUTH_FAILED);
  assert.equal(classifyDialError(Object.assign(new Error("denied"), { level: "client-authentication" })).status, FLEET_STATUS.AUTH_FAILED);
  assert.equal(classifyDialError(new Error("Permission denied (publickey)")).status, FLEET_STATUS.AUTH_FAILED);
  assert.equal(classifyDialError(new Error("Host denied (verification failed)")).status, FLEET_STATUS.UNREACHABLE);
  assert.equal(classifyDialError(new Error("Operation aborted")).status, FLEET_STATUS.CANCELLED);
  assert.equal(classifyDialError(new Error("Timed out while waiting for handshake")).status, FLEET_STATUS.UNREACHABLE);
  assert.equal(classifyDialError("plain string").error, "plain string");
});

test("tail line limits are clamped", () => {
  assert.equal(normalizeTailLines(undefined), 100);
  assert.equal(normalizeTailLines(0), 100);
  assert.equal(normalizeTailLines("25"), 25);
  assert.equal(normalizeTailLines(99999), 2000);
  assert.equal(isFinalStatus(FLEET_STATUS.RUNNING), false);
  assert.equal(isFinalStatus(FLEET_STATUS.OK), true);
});

test("duplicate host names are disambiguated with their id", () => {
  assert.deepEqual(
    hostDisplayNames([
      { hostId: "a", label: "web" },
      { hostId: "b", label: "web" },
      { hostId: "c", hostname: "db.internal" },
      { hostId: "d" },
    ]),
    ["web [a]", "web [b]", "db.internal", "d"],
  );
});

test("identical results collapse into one group with counts in the summary", () => {
  const result = groupFleetResults([
    { hostId: "1", label: "a", status: "ok", exitCode: 0, stdout: "same\n" },
    { hostId: "2", label: "b", status: "ok", exitCode: 0, stdout: "same\n" },
    { hostId: "3", label: "c", status: "ok", exitCode: 0, stdout: "other\n" },
    { hostId: "4", label: "d", status: "unreachable", error: "ECONNREFUSED" },
  ]);
  assert.deepEqual(result.summary, { total: 4, ok: 3, unreachable: 1 });
  assert.equal(result.groups.length, 3);
  assert.deepEqual(result.groups[0], { status: "ok", hostCount: 2, hosts: ["a", "b"], exitCode: 0, stdout: "same\n" });
  assert.equal(result.groups[2].error, "ECONNREFUSED");
  assert.equal(result.responseTruncated, undefined);
});

test("tailLines keeps the last lines and reports omitted ones", () => {
  const stdout = Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n");
  const [group] = groupFleetResults([{ hostId: "1", status: "ok", exitCode: 0, stdout }], { tailLines: 5 }).groups;
  assert.equal(group.stdout.split("\n").filter(Boolean).length, 5);
  assert.match(group.stdout, /line 49/);
  assert.ok(group.omittedLines >= 45);
  assert.equal(group.truncated, true);
});

test("large fan-outs list a bounded number of hosts per group", () => {
  const entries = Array.from({ length: 450 }, (_, i) => ({ hostId: `h${i}`, label: `host-${i}`, status: "ok", exitCode: 0, stdout: "ok\n" }));
  const [group] = groupFleetResults(entries).groups;
  assert.equal(group.hostCount, 450);
  assert.equal(group.hosts.length, 200);
  assert.equal(group.moreHosts, 250);
});

test("responses are kept under the size budget by shrinking output, then host lists", () => {
  const entries = Array.from({ length: 120 }, (_, i) => ({
    hostId: `h${i}`,
    label: `host-${i}`,
    status: "ok",
    exitCode: 0,
    stdout: `${i} ${"z".repeat(5000)}`,
  }));
  const result = groupFleetResults(entries);
  assert.equal(result.responseTruncated, true);
  assert.ok(JSON.stringify(result.groups).length <= DEFAULT_MAX_RESPONSE_CHARS);
  assert.equal(result.summary.ok, 120, "statuses survive truncation");
});
