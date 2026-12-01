import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

import {
  buildAllTerminalAiInfos,
  useTerminalAiContexts,
  type AIExecutorScopeRequest,
} from "./useTerminalAiContexts.ts";
import type { TerminalContextReader } from "../../domain/terminalContextRead";
import type { ExecutorContext, NetcattyBridge } from "../../infrastructure/ai/cattyAgent/executor";
import {
  forgetClosedTerminalSessionsForChats,
  recordChatOpenedTerminalSession,
  resetChatOpenedTerminalSessionsForTests,
} from "../../infrastructure/ai/chatOpenedTerminalSessions";
import {
  createCattyToolsFromCatalog,
  withCattyToolContext,
} from "../../infrastructure/ai/harness/capabilityTools";
import type { Host, TerminalSession, Workspace } from "../../types";

const makeSession = (overrides: Partial<TerminalSession> & { id: string }): TerminalSession => ({
  hostId: "",
  hostLabel: "",
  username: "",
  hostname: "host.example",
  status: "connected",
  ...overrides,
} as TerminalSession);

const makeHost = (overrides: Partial<Host> & { id: string }): Host => ({
  label: overrides.id,
  hostname: `${overrides.id}.example`,
  ...overrides,
} as Host);

test("buildAllTerminalAiInfos lists every live terminal, including those without a mounted AI context", () => {
  // t-1 belongs to a tab with a mounted AI panel context; t-2's tab never
  // mounted one. Both must appear so the global session manager offers t-2
  // as a rebind target (rebinding creates the association on demand).
  const sessionHostsMap = new Map([
    ["t-1", makeHost({ id: "h-1" })],
  ]);
  const infos = buildAllTerminalAiInfos(
    [makeSession({ id: "t-1", hostId: "h-1" }), makeSession({ id: "t-2", hostId: "h-2", customName: "core" })],
    sessionHostsMap,
    [makeHost({ id: "h-1" })],
    [],
    "linux",
  );

  assert.deepEqual(infos.map((info) => info.sessionId), ["t-1", "t-2"]);
  const contextless = infos.find((info) => info.sessionId === "t-2")!;
  assert.equal(contextless.hostId, "h-2", "context-less terminal keeps its host linkage for the rebind");
  assert.equal(contextless.label, "core");
  assert.equal(contextless.connected, true);
});

test("buildAllTerminalAiInfos skips id-less entries and dedupes session ids", () => {
  const infos = buildAllTerminalAiInfos(
    [
      makeSession({ id: "t-1" }),
      makeSession({ id: "t-1", hostId: "h-9" }),
      makeSession({ id: "", hostId: "h-3" }),
    ],
    new Map(),
    [],
    [],
    "linux",
  );
  assert.deepEqual(infos.map((info) => info.sessionId), ["t-1"]);
});

test("AIChatPanelsHost receives store-derived terminal infos instead of deriving them from mounted AI contexts", () => {
  const supportSource = readFileSync(
    new URL("../../components/terminalLayer/TerminalLayerSupport.tsx", import.meta.url),
    "utf8",
  );
  assert.match(supportSource, /appTerminalSessions=\{appTerminalSessions\}/);
  assert.doesNotMatch(
    supportSource,
    /for \(const context of contextsByTabId\.values\(\)\)/,
    "rebind targets must not be limited to tabs with a mounted AI context",
  );

  const bridgeSource = readFileSync(
    new URL("../../components/terminalLayer/TerminalLayerTabBridge.tsx", import.meta.url),
    "utf8",
  );
  assert.match(bridgeSource, /appTerminalInfos/);

  const contextsHookSource = readFileSync(
    new URL("./useTerminalAiContexts.ts", import.meta.url),
    "utf8",
  );
  assert.match(
    contextsHookSource,
    /retainStableAiTerminalSessionInfos/,
    "appTerminalInfos must retain array identity across structurally identical terminal updates",
  );
});

// ── resolveAIExecutorContext: the scope Catty's terminal tools enforce ──

async function renderExecutorScope(initialSessions: TerminalSession[], workspaces: Workspace[] = []) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const sessionsRef = { current: initialSessions };
  const workspacesRef = { current: workspaces };
  const readers = new Map<string, TerminalContextReader>();
  let resolver: ((scope: AIExecutorScopeRequest) => ExecutorContext) | undefined;
  function Harness() {
    const { resolveAIExecutorContext } = useTerminalAiContexts({
      hosts: [],
      hostsRef: { current: [] },
      portForwardingRules: [],
      portForwardingRulesRef: { current: [] },
      mountedAiTabIds: [],
      sessionHostsMap: new Map(),
      sessions: sessionsRef.current,
      sessionsRef,
      terminalContextReadersRef: { current: readers },
      workspaces: workspacesRef.current,
      workspacesRef,
    });
    resolver = resolveAIExecutorContext as (scope: AIExecutorScopeRequest) => ExecutorContext;
    return null;
  }
  let renderer: ReactTestRenderer | undefined;
  await act(async () => {
    renderer = create(React.createElement(Harness));
  });
  return {
    resolve: (scope: AIExecutorScopeRequest) => resolver!(scope),
    ids: (scope: AIExecutorScopeRequest) => resolver!(scope).sessions.map((entry) => entry.sessionId),
    sessionsRef,
    readers,
    unmount: () => act(async () => renderer!.unmount()),
  };
}

test("resolveAIExecutorContext adds the live sessions host_open opened for this chat only", async (t) => {
  resetChatOpenedTerminalSessionsForTests();
  t.after(() => resetChatOpenedTerminalSessionsForTests());
  const view = await renderExecutorScope([makeSession({ id: "tab-20" }), makeSession({ id: "other-tab" })]);
  t.after(() => view.unmount());
  const scope = { type: "terminal" as const, targetId: "tab-20", chatSessionId: "chat-1" };

  assert.deepEqual(view.ids(scope), ["tab-20"]);
  // host_open runs mid-turn: the tab enters the store and the registry.
  view.sessionsRef.current = [...view.sessionsRef.current, makeSession({ id: "opened-13" })];
  recordChatOpenedTerminalSession("chat-1", "opened-13");
  recordChatOpenedTerminalSession("chat-1", "not-live-yet");
  assert.deepEqual(view.ids(scope), ["tab-20", "opened-13"]);
  assert.deepEqual(view.ids({ ...scope, chatSessionId: "chat-2" }), ["tab-20"], "other chats do not inherit it");
  assert.deepEqual(view.ids({ type: "terminal", targetId: "tab-20" }), ["tab-20"]);

  forgetClosedTerminalSessionsForChats(["opened-13"]);
  assert.deepEqual(view.ids(scope), ["tab-20"]);
});

test("resolveAIExecutorContext honors all-open (and Catty Fleet Mode, which the panel maps to it)", async (t) => {
  resetChatOpenedTerminalSessionsForTests();
  t.after(() => resetChatOpenedTerminalSessionsForTests());
  const workspace = {
    id: "ws-1",
    title: "Prod",
    root: {
      id: "split",
      type: "split",
      direction: "horizontal",
      children: [
        { id: "p1", type: "pane", sessionId: "ws-a" },
        { id: "p2", type: "pane", sessionId: "ws-b" },
      ],
    },
  } as unknown as Workspace;
  const view = await renderExecutorScope([
    makeSession({ id: "ws-a" }),
    makeSession({ id: "ws-b" }),
    makeSession({ id: "solo" }),
    makeSession({ id: "hidden", hiddenFromTabs: true } as Partial<TerminalSession> & { id: string }),
  ], [workspace]);
  t.after(() => view.unmount());

  const workspaceScope = { type: "workspace" as const, targetId: "ws-1", chatSessionId: "chat-1" };
  assert.deepEqual(view.ids(workspaceScope), ["ws-a", "ws-b"]);
  assert.deepEqual(view.ids({ ...workspaceScope, sessionScopeMode: "current" }), ["ws-a", "ws-b"]);
  const allOpen = view.resolve({ ...workspaceScope, sessionScopeMode: "all-open" });
  assert.deepEqual(allOpen.sessions.map((entry) => entry.sessionId), ["ws-a", "ws-b", "solo", "hidden"]);
  assert.equal(allOpen.workspaceId, "ws-1");
  assert.equal(allOpen.workspaceName, "Prod");
  assert.ok(allOpen.detachedSessionIds?.has("hidden"), "silent tabs keep the remote display reader");
  assert.deepEqual(
    view.ids({ type: "terminal", targetId: "solo", sessionScopeMode: "all-open" }),
    ["solo", "ws-a", "ws-b", "hidden"],
  );
});

test("regression: terminal_execute and terminal_read_context accept the tab host_open just opened", async (t) => {
  // Real-world report: Catty in tab 20-8L20 called host_open for 13-4A800;
  // get_environment listed the new tab, but both terminal tools rejected it
  // with "is not in the current AI scope".
  resetChatOpenedTerminalSessionsForTests();
  t.after(() => resetChatOpenedTerminalSessionsForTests());
  const view = await renderExecutorScope([makeSession({ id: "tab-20-8L20", protocol: "ssh" } as Partial<TerminalSession> & { id: string })]);
  t.after(() => view.unmount());
  const opened = "3383f831-7cd6-452d-bd79-4e590009ad39";
  view.sessionsRef.current = [
    ...view.sessionsRef.current,
    makeSession({ id: opened, protocol: "ssh", hostname: "13-4A800" } as Partial<TerminalSession> & { id: string }),
  ];
  recordChatOpenedTerminalSession("chat-catty", opened);
  view.readers.set(opened, async () => ({ ok: true, lines: ["user@13-4A800:~$"] } as never));

  const execs: Array<[string, string]> = [];
  const bridge = {
    aiExec: async (sessionId: string, command: string) => {
      execs.push([sessionId, command]);
      return { ok: true, stdout: "13-4A800", stderr: "", exitCode: 0 };
    },
  } as unknown as NetcattyBridge;
  const scope = { type: "terminal" as const, targetId: "tab-20-8L20", chatSessionId: "chat-catty" };
  const { tools, toolsContext } = createCattyToolsFromCatalog(
    bridge,
    () => view.resolve(scope),
    [],
    "auto",
    undefined,
    "chat-catty",
  );

  const executed = await withCattyToolContext(tools.terminal_execute, toolsContext.terminal_execute)
    .execute({ sessionId: opened, command: "hostname" }) as { error?: string; stdout?: string };
  assert.equal(executed.error, undefined, executed.error);
  assert.deepEqual(execs, [[opened, "hostname"]]);

  const read = await withCattyToolContext(tools.terminal_read_context, toolsContext.terminal_read_context)
    .execute({ sessionId: opened }) as { ok?: boolean; error?: string };
  assert.doesNotMatch(String(read.error ?? ""), /not in the current AI scope/);
});
