"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = require("@modelcontextprotocol/sdk/inMemory.js");
const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { ToolListChangedNotificationSchema } = require("@modelcontextprotocol/sdk/types.js");

const { listMcpTools } = require("../capabilities/codegen/toolSurfaces.cjs");
const {
  FLEET_CALL_NAME,
  FLEET_LOADER_NAME,
  FLEET_PROFILE_TOOLSETS,
  FLEET_PROFILE_TOOLSET_NAMES,
  FLEET_TOOL_DESCRIPTIONS,
  FLEET_TOOL_NAMES,
  buildFleetProfileCatalog,
  coerceArgsForShape,
  registerFleetMcpTools,
  resolveMcpToolProfile,
} = require("./fleetMcpTools.cjs");

const EAGER_BUDGET_BYTES = 6.5 * 1024;

async function connect({ rpcResult = { ok: true }, guardWriteOperation = () => null } = {}) {
  const server = new McpServer({ name: "netcatty-test", version: "1.0.0" });
  const calls = [];
  const registration = registerFleetMcpTools(server, {
    rpcCall: async (method, params) => {
      calls.push([method, params]);
      return typeof rpcResult === "function" ? rpcResult(method, params) : rpcResult;
    },
    scopeParams: { chatSessionId: "__external_mcp__" },
    guardWriteOperation,
    catalogDescription: (_name, fallback) => fallback,
  });
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "fleet-test-client", version: "1.0.0" });
  let listChanged = 0;
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
    listChanged += 1;
  });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    calls,
    registration,
    get listChanged() {
      return listChanged;
    },
    close: () => client.close(),
  };
}

function sampleValue(field) {
  if (Array.isArray(field.enum)) return field.enum[0];
  if (field.type === "number") return 1;
  if (field.type === "boolean") return true;
  if (field.type === "array") return ["x"];
  return "x";
}

function minimalArgs(toolDef) {
  const args = {};
  for (const [key, field] of Object.entries(toolDef.inputShape || {})) {
    if (!field.optional) args[key] = sampleValue(field);
  }
  return args;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("fleet profile starts with six compact eager tools", async () => {
  const h = await connect();
  try {
    const { tools } = await h.client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name), [...FLEET_TOOL_NAMES, FLEET_LOADER_NAME, FLEET_CALL_NAME]);
    assert.deepEqual(h.registration.initialToolNames, tools.map((tool) => tool.name));
    const bytes = Buffer.byteLength(JSON.stringify(tools));
    assert.ok(bytes <= EAGER_BUDGET_BYTES, `eager fleet tools are ${bytes} bytes (budget ${EAGER_BUDGET_BYTES})`);
    for (const [name, description] of Object.entries(FLEET_TOOL_DESCRIPTIONS)) {
      assert.ok(description.length <= 300, `${name} description is ${description.length} chars`);
    }
  } finally {
    await h.close();
  }
});

test("eager tools use native JSON types and MCP annotations", async () => {
  const h = await connect();
  try {
    const { tools } = await h.client.listTools();
    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
    const exec = byName.fleet_exec.inputSchema;
    assert.equal(exec.properties.hosts.type, "array");
    assert.equal(exec.properties.hosts.items.type, "string");
    assert.equal(exec.properties.sudo.type, "boolean");
    assert.equal(exec.properties.all.type, "boolean");
    assert.equal(exec.properties.waitSec.type, "integer");
    assert.equal(exec.properties.waitSec.maximum, 100);
    assert.equal(exec.properties.concurrency.maximum, 64);
    assert.deepEqual(exec.required, ["command"]);
    assert.ok(byName.fleet_hosts.inputSchema.properties.hosts.description, "selector fields are described once, on fleet_hosts");
    assert.equal(exec.properties.hosts.description, undefined);
    assert.deepEqual(byName.fleet_files.inputSchema.properties.action.enum, ["ls", "stat", "read", "write"]);

    assert.equal(byName.fleet_hosts.annotations.readOnlyHint, true);
    assert.equal(byName.fleet_exec.annotations.destructiveHint, true);
    assert.equal(byName.fleet_exec.annotations.openWorldHint, true);
    assert.equal(byName.fleet_job.annotations.idempotentHint, true);
    assert.equal(byName[FLEET_LOADER_NAME].annotations.readOnlyHint, true);
    assert.equal(byName[FLEET_CALL_NAME].annotations.destructiveHint, true);
  } finally {
    await h.close();
  }
});

test("fleet tools pass native values to the RPC and keep results compact", async () => {
  const h = await connect({ rpcResult: { ok: true, summary: { total: 1, ok: 1 }, groups: [] } });
  try {
    const result = await h.client.callTool({
      name: "fleet_exec",
      arguments: { command: "uptime", hosts: ["web-1", "db"], sudo: true, waitSec: 5 },
    });
    assert.deepEqual(h.calls.at(-1), ["netcatty/fleetExec", {
      chatSessionId: "__external_mcp__",
      command: "uptime",
      hosts: ["web-1", "db"],
      sudo: true,
      waitSec: 5,
    }]);
    assert.equal(result.content[0].text, JSON.stringify({ ok: true, summary: { total: 1, ok: 1 }, groups: [] }));

    await h.client.callTool({ name: "fleet_hosts", arguments: { hosts: "[\"a\",\"b\"]", all: "false" } });
    assert.deepEqual(h.calls.at(-1)[1].hosts, ["a", "b"], "legacy JSON-string arrays still work");
    assert.equal(h.calls.at(-1)[1].all, false);

    const invalid = await h.client.callTool({ name: "fleet_exec", arguments: { command: "x", waitSec: 500 } });
    assert.equal(invalid.isError, true, "out-of-range numbers are rejected by the schema");
  } finally {
    await h.close();
  }
});

test("RPC failures surface as MCP errors", async () => {
  const h = await connect({ rpcResult: { ok: false, code: "FLEET_MODE_DISABLED", error: "Fleet Mode is off." } });
  try {
    const result = await h.client.callTool({ name: "fleet_job", arguments: { action: "list" } });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Fleet Mode is off/);
  } finally {
    await h.close();
  }
});

test("load_netcatty_tools registers wrapper tools once and notifies the client", async () => {
  const h = await connect();
  try {
    const first = await h.client.callTool({ name: FLEET_LOADER_NAME, arguments: { toolset: "terminal" } });
    const payload = JSON.parse(first.content[0].text);
    assert.deepEqual(payload.newlyLoaded, ["terminal"]);
    assert.deepEqual(payload.actions.terminal, Object.keys(FLEET_PROFILE_TOOLSETS.terminal));
    await tick();
    assert.ok(h.listChanged >= 1, "tools/list_changed was sent");
    const again = JSON.parse((await h.client.callTool({ name: FLEET_LOADER_NAME, arguments: { toolset: "terminal" } })).content[0].text);
    assert.deepEqual(again.newlyLoaded, []);
    assert.deepEqual(again.alreadyLoaded, ["terminal"]);

    const all = JSON.parse((await h.client.callTool({ name: FLEET_LOADER_NAME, arguments: { toolset: "all" } })).content[0].text);
    assert.deepEqual([...all.newlyLoaded, ...all.alreadyLoaded].sort(), [...FLEET_PROFILE_TOOLSET_NAMES].sort());
    const { tools } = await h.client.listTools();
    assert.equal(tools.length, 6 + FLEET_PROFILE_TOOLSET_NAMES.length);
    const remote = tools.find((tool) => tool.name === "remote_desktop");
    assert.equal(remote.annotations.readOnlyHint, true);
    assert.equal(tools.find((tool) => tool.name === "sftp").annotations.destructiveHint, true);
  } finally {
    await h.close();
  }
});

test("wrapper tools dispatch actions with native args, nested args and help", async () => {
  const h = await connect();
  try {
    await h.client.callTool({ name: FLEET_LOADER_NAME, arguments: { toolset: "all" } });
    await h.client.callTool({
      name: "terminal",
      arguments: { action: "execute_bulk", sessionIds: ["s1", "s2"], command: "uptime" },
    });
    const [method, params] = h.calls.at(-1);
    const bulkTool = listMcpTools().find((tool) => tool.mcpTool === "terminal_execute_bulk");
    assert.equal(method, bulkTool.rpcMethod);
    assert.equal(params.command, "uptime");
    assert.ok(JSON.stringify(params).includes("s2"), "native arrays reach the legacy string field");

    await h.client.callTool({ name: "vault", arguments: { action: "hosts_list", args: { query: "web" } } });
    const hostsTool = listMcpTools().find((tool) => tool.mcpTool === "vault_hosts_list");
    assert.equal(h.calls.at(-1)[0], hostsTool.rpcMethod);
    assert.equal(h.calls.at(-1)[1].query, "web");

    const help = await h.client.callTool({ name: "sftp", arguments: { action: "help" } });
    assert.match(help.content[0].text, /^list \(sftp_list\):/m);
    assert.match(help.content[0].text, /write \(sftp_write_file\):/);

    const missing = await h.client.callTool({ name: "terminal", arguments: { action: "execute" } });
    assert.equal(missing.isError, true);
    assert.match(missing.content[0].text, /invalid arguments for terminal_execute/);
    assert.match(missing.content[0].text, /Expected:/);
  } finally {
    await h.close();
  }
});

test("netcatty_call reaches every catalog tool and lists valid names for unknown ones", async () => {
  const h = await connect();
  try {
    for (const toolDef of listMcpTools()) {
      const before = h.calls.length;
      const result = await h.client.callTool({ name: FLEET_CALL_NAME, arguments: { tool: toolDef.mcpTool, args: minimalArgs(toolDef) } });
      assert.notEqual(result.isError, true, `${toolDef.mcpTool}: ${result.content?.[0]?.text}`);
      assert.ok(
        h.calls.slice(before).some(([method]) => method === toolDef.rpcMethod),
        `${toolDef.mcpTool} should call ${toolDef.rpcMethod}`,
      );
    }
    const unknown = await h.client.callTool({ name: FLEET_CALL_NAME, arguments: { tool: "rm_everything" } });
    assert.equal(unknown.isError, true);
    assert.match(unknown.content[0].text, /fleet: fleet_hosts, fleet_exec, fleet_job, fleet_files/);
    assert.match(unknown.content[0].text, /terminal: get_environment/);
  } finally {
    await h.close();
  }
});

test("every catalog MCP tool is eager or reachable through exactly one wrapper action", async () => {
  const catalog = listMcpTools();
  const { toolsetByTool } = buildFleetProfileCatalog(catalog);
  for (const toolDef of catalog) {
    assert.ok(
      FLEET_TOOL_NAMES.includes(toolDef.mcpTool) || toolsetByTool.has(toolDef.mcpTool),
      `${toolDef.mcpTool} is not reachable from the fleet profile`,
    );
  }
  const h = await connect();
  try {
    await h.client.callTool({ name: FLEET_LOADER_NAME, arguments: { toolset: "all" } });
    const byName = new Map(catalog.map((tool) => [tool.mcpTool, tool]));
    for (const [toolset, actions] of Object.entries(FLEET_PROFILE_TOOLSETS)) {
      for (const [action, toolName] of Object.entries(actions)) {
        const toolDef = byName.get(toolName);
        const before = h.calls.length;
        const result = await h.client.callTool({ name: toolset, arguments: { action, ...minimalArgs(toolDef) } });
        assert.notEqual(result.isError, true, `${toolset}.${action}: ${result.content?.[0]?.text}`);
        assert.ok(h.calls.slice(before).some(([method]) => method === toolDef.rpcMethod), `${toolset}.${action}`);
      }
    }
  } finally {
    await h.close();
  }
});

test("the fleet mapping fails loudly when the catalog gains an unmapped tool", () => {
  const catalog = listMcpTools();
  const extra = { ...catalog[0], mcpTool: "brand_new_tool", rpcMethod: "netcatty/brandNew" };
  assert.throws(() => buildFleetProfileCatalog([...catalog, extra]), /missing.*brand_new_tool/);
  assert.throws(() => buildFleetProfileCatalog(catalog.filter((tool) => tool.mcpTool !== "sftp_list")), /unknown.*sftp_list/);
});

test("argument coercion keeps legacy string fields working with native JSON", () => {
  const shape = {
    sessionIds: { type: "string" },
    timeoutMs: { type: "number", optional: true },
    flag: { type: "boolean", optional: true },
  };
  assert.deepEqual(
    coerceArgsForShape(shape, { sessionIds: ["a", "b"], timeoutMs: "1500", flag: true, extra: 1, gone: null }),
    { sessionIds: "[\"a\",\"b\"]", timeoutMs: 1500, flag: true, extra: 1 },
  );
  assert.deepEqual(coerceArgsForShape(shape, { sessionIds: 7, timeoutMs: "soon" }), { sessionIds: "7", timeoutMs: "soon" });
  assert.deepEqual(coerceArgsForShape(shape, undefined), {});
});

test("profile selection comes from NETCATTY_MCP_PROFILE", () => {
  assert.equal(resolveMcpToolProfile({ NETCATTY_MCP_PROFILE: "fleet" }), "fleet");
  assert.equal(resolveMcpToolProfile({ NETCATTY_MCP_PROFILE: "FLEET" }), "standard");
  assert.equal(resolveMcpToolProfile({}), "standard");
});
