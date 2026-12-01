import test from "node:test";
import assert from "node:assert/strict";

import {
  resolveAgentScopeSessionIds,
  resolveAgentScopeSessions,
  resolveEffectiveSessionScopeMode,
} from "./aiSessionScopeSessions";

const session = (sessionId: string, label = sessionId) => ({ sessionId, label });

test("current mode only exposes the chat's own scope", () => {
  const scoped = [session("a")];
  const all = [session("a"), session("b")];
  assert.deepEqual(resolveAgentScopeSessions({ mode: "current", scopedSessions: scoped, allOpenSessions: all }), scoped);
});

test("all-open mode merges app-wide sessions after the scoped ones", () => {
  const scoped = [session("a")];
  const all = [session("b"), session("a")];
  const merged = resolveAgentScopeSessions({ mode: "all-open", scopedSessions: scoped, allOpenSessions: all });
  assert.deepEqual(merged.map((entry) => entry.sessionId), ["a", "b"]);
});

test("all-open mode keeps scoped entries authoritative on duplicate sessionIds", () => {
  const scoped = [session("a", "scoped-label")];
  const all = [session("a", "stale-label")];
  const merged = resolveAgentScopeSessions({ mode: "all-open", scopedSessions: scoped, allOpenSessions: all });
  assert.equal(merged.length, 1);
  assert.equal(merged[0].label, "scoped-label");
});

test("all-open mode without an app-wide list falls back to the scope", () => {
  const scoped = [session("a")];
  assert.deepEqual(
    resolveAgentScopeSessions({ mode: "all-open", scopedSessions: scoped, allOpenSessions: [] }),
    scoped,
  );
  assert.deepEqual(
    resolveAgentScopeSessions({ mode: "all-open", scopedSessions: scoped }),
    scoped,
  );
});

test("sessions without a sessionId are forwarded once each", () => {
  type Anonymous = { sessionId?: string; label: string };
  const scoped: Anonymous[] = [{ label: "anonymous" }];
  const all: Anonymous[] = [{ label: "other" }];
  const merged = resolveAgentScopeSessions<Anonymous>({ mode: "all-open", scopedSessions: scoped, allOpenSessions: all });
  assert.deepEqual(merged.map((entry) => entry.label), ["anonymous", "other"]);
});

test("executor scope ids: current mode is the chat's scope plus its live host_open sessions", () => {
  const ids = resolveAgentScopeSessionIds({
    mode: "current",
    scopedSessionIds: ["tab-20"],
    liveSessionIds: ["tab-20", "opened-13", "other-tab"],
    chatOpenedSessionIds: ["opened-13", "closed-tab"],
  });
  assert.deepEqual(ids, ["tab-20", "opened-13"], "closed host_open tabs and unrelated tabs stay out");
});

test("executor scope ids: all-open adds every live terminal after the scope, deduplicated", () => {
  const ids = resolveAgentScopeSessionIds({
    mode: "all-open",
    scopedSessionIds: ["tab-20", "tab-20"],
    liveSessionIds: ["other-tab", "tab-20", "opened-13"],
    chatOpenedSessionIds: ["opened-13"],
  });
  assert.deepEqual(ids, ["tab-20", "opened-13", "other-tab"]);
});

test("executor scope ids: an empty app keeps the scope (never locks the agent out of its own tab)", () => {
  assert.deepEqual(
    resolveAgentScopeSessionIds({ mode: "all-open", scopedSessionIds: ["tab-20"], liveSessionIds: [] }),
    ["tab-20"],
  );
  assert.deepEqual(
    resolveAgentScopeSessionIds({ mode: "current", scopedSessionIds: [], liveSessionIds: ["x"] }),
    [],
  );
});

test("Catty Fleet Mode widens the tool scope to every open tab; off keeps the user's setting", () => {
  assert.equal(resolveEffectiveSessionScopeMode("current", true), "all-open");
  assert.equal(resolveEffectiveSessionScopeMode("all-open", true), "all-open");
  assert.equal(resolveEffectiveSessionScopeMode("current", false), "current");
  assert.equal(resolveEffectiveSessionScopeMode("all-open", false), "all-open");
});
