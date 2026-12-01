"use strict";

/**
 * Fleet MCP tool profile (External MCP Fleet Mode).
 *
 * Eager surface (6 tools): fleet_hosts, fleet_exec, fleet_job, fleet_files,
 * load_netcatty_tools and netcatty_call. Every other catalog MCP tool stays
 * reachable through consolidated `{ action }` wrapper tools loaded on demand
 * (terminal, sftp, vault, notes, automation, portforward, attachments,
 * remote_desktop) or through netcatty_call for clients that ignore
 * notifications/tools/list_changed.
 *
 * Wrappers and netcatty_call reuse the catalog tool handlers, so observer
 * guards, result formatting and bridge-side permission checks are unchanged.
 */

const { z } = require("zod");
const { listMcpTools } = require("../capabilities/codegen/toolSurfaces.cjs");
const {
  buildZodField,
  buildZodSchema,
  createToolHandler,
} = require("../capabilities/codegen/mcpToolRegistry.cjs");

const FLEET_TOOL_NAMES = Object.freeze(["fleet_hosts", "fleet_exec", "fleet_job", "fleet_files"]);
const FLEET_LOADER_NAME = "load_netcatty_tools";
const FLEET_CALL_NAME = "netcatty_call";
const HELP_ACTION = "help";

/** Wrapper tool name → { action → catalog MCP tool }. */
const FLEET_PROFILE_TOOLSETS = Object.freeze({
  terminal: Object.freeze({
    environment: "get_environment",
    open: "host_open",
    close: "session_close",
    reconnect: "session_reconnect",
    recover: "session_recover",
    execute: "terminal_execute",
    start: "terminal_start",
    poll: "terminal_poll",
    stop: "terminal_stop",
    read_context: "terminal_read_context",
    execute_bulk: "terminal_execute_bulk",
    start_bulk: "terminal_start_bulk",
    poll_bulk: "terminal_poll_bulk",
    stop_bulk: "terminal_stop_bulk",
  }),
  sftp: Object.freeze({
    list: "sftp_list",
    read: "sftp_read_file",
    write: "sftp_write_file",
    download: "sftp_download",
    upload: "sftp_upload",
    stat: "sftp_stat",
    home: "sftp_home",
    mkdir: "sftp_mkdir",
    delete: "sftp_delete",
    rename: "sftp_rename",
    chmod: "sftp_chmod",
  }),
  vault: Object.freeze({
    hosts_list: "vault_hosts_list",
    host_get: "host_get",
    hosts_create: "vault_hosts_create",
    hosts_update: "vault_hosts_update",
    hosts_delete: "vault_hosts_delete",
    hosts_import: "vault_hosts_import",
    host_notes_get: "host_notes_get",
    host_notes_set: "host_notes_set",
    identities_list: "vault_identities_list",
    proxy_profiles_list: "vault_proxy_profiles_list",
    groups_list: "vault_groups_list",
    groups_create: "vault_groups_create",
    groups_update: "vault_groups_update",
    groups_delete: "vault_groups_delete",
  }),
  notes: Object.freeze({
    list: "vault_notes_list",
    get: "vault_notes_get",
    create: "vault_notes_create",
    update: "vault_notes_update",
    delete: "vault_notes_delete",
    import: "vault_notes_import",
  }),
  automation: Object.freeze({
    snippets_list: "snippets_list",
    snippets_get: "snippets_get",
    snippets_run: "snippets_run",
    snippets_create: "snippets_create",
    snippets_update: "snippets_update",
    snippets_delete: "snippets_delete",
    scripts_list: "scripts_list",
    scripts_get: "scripts_get",
    scripts_create: "scripts_create",
    scripts_update: "scripts_update",
    scripts_delete: "scripts_delete",
    scripts_run: "scripts_run",
    scripts_reference: "scripts_reference",
    scripts_runs_list: "scripts_runs_list",
    scripts_run_stop: "scripts_run_stop",
    scripts_run_pause: "scripts_run_pause",
    scripts_run_resume: "scripts_run_resume",
    scripts_targets_set: "scripts_targets_set",
    host_connect_scripts_list: "host_connect_scripts_list",
    host_connect_scripts_set: "host_connect_scripts_set",
  }),
  portforward: Object.freeze({
    rules_list: "portforward_rules_list",
    tunnels_list: "portforward_tunnels_list",
    rules_create: "portforward_rules_create",
    rules_update: "portforward_rules_update",
    rules_duplicate: "portforward_rules_duplicate",
    rules_delete: "portforward_rules_delete",
    start: "portforward_start",
    stop: "portforward_stop",
  }),
  attachments: Object.freeze({
    list: "list_attachments",
    read: "read_attachment",
  }),
  remote_desktop: Object.freeze({
    read_screen: "remote_desktop_read_screen",
  }),
});

const FLEET_PROFILE_TOOLSET_NAMES = Object.freeze(Object.keys(FLEET_PROFILE_TOOLSETS));
const FLEET_LOADABLE_TOOLSET_NAMES = Object.freeze([...FLEET_PROFILE_TOOLSET_NAMES, "all"]);

const READ_ONLY_TOOLSETS = new Set(["attachments", "remote_desktop"]);

// Eager fleet tools advertise real bounds (the controller clamps the same way).
const EAGER_NUMBER_LIMITS = Object.freeze({
  limit: 500,
  waitSec: 100,
  timeoutSec: 3600,
  concurrency: 64,
  tailLines: 2000,
  maxBytes: 1024 * 1024,
});
const SELECTOR_FIELDS = new Set(["hosts", "group", "tags", "query", "all", "exclude"]);

const FLEET_TOOL_DESCRIPTIONS = Object.freeze({
  fleet_hosts: "Preview which vault SSH hosts a selector targets (no secrets). Selector: hosts (ids, labels or hostnames), group, tags, query, all, exclude. Check large or unfamiliar target sets before fleet_exec.",
  fleet_exec: "Run a POSIX shell command on one or many vault SSH hosts in parallel. Headless SSH, no terminal tab needed: prefer it over opening a tab. Same selector as fleet_hosts. sudo:true uses each host's stored password. Identical outputs are grouped; if still running after waitSec, poll with fleet_job.",
  fleet_job: "Poll a fleet_exec job (optionally waiting up to waitSec), stop it, or list your jobs.",
  fleet_files: "ls, stat, read or write one remote path on one or many vault SSH hosts over SFTP. Headless, no terminal tab needed: prefer it over opening a tab. Same selector as fleet_hosts. sudo:true uses the stored password. write takes content (utf8 or base64) and an optional octal mode such as \"0644\".",
});

const FLEET_TOOL_ANNOTATIONS = Object.freeze({
  fleet_hosts: Object.freeze({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }),
  fleet_exec: Object.freeze({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }),
  fleet_job: Object.freeze({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }),
  fleet_files: Object.freeze({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true }),
});

const LOADER_DESCRIPTION = "Load more Netcatty tools: terminal (tab sessions), sftp, vault, notes, automation (snippets, scripts), portforward, attachments, remote_desktop, or all. Each adds one tool taking {action, ...args}; action help lists args.";
const CALL_DESCRIPTION = "Call any Netcatty catalog tool by name, e.g. {tool:\"vault_hosts_list\",args:{}}. Use when loaded tools do not show up in your client. Unknown names return the valid list.";

/**
 * Compact eager schema: selector fields are described once (fleet_hosts) and
 * numbers carry their real maximum instead of the safe-integer bound.
 */
function buildEagerShape(toolName, inputShape) {
  const shape = {};
  for (const [key, field] of Object.entries(inputShape || {})) {
    const description = toolName !== "fleet_hosts" && SELECTOR_FIELDS.has(key) ? "" : field.description;
    let schema = field.type === "number"
      ? z.number().int().min(0).max(EAGER_NUMBER_LIMITS[key] ?? Number.MAX_SAFE_INTEGER)
      : buildZodField({ ...field, description: "", optional: false });
    if (description) schema = schema.describe(description);
    if (field.optional) schema = schema.optional();
    shape[key] = schema;
  }
  return shape;
}

function textResult(text, isError = false) {
  return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
}

/**
 * Build and validate the fleet-profile mapping: every catalog MCP tool must be
 * eager or reachable through exactly one wrapper action.
 */
function buildFleetProfileCatalog(toolDefs = listMcpTools()) {
  const toolsByName = new Map(toolDefs.map((tool) => [tool.mcpTool, tool]));
  const assigned = [...FLEET_TOOL_NAMES];
  const toolsetByTool = new Map();
  for (const toolset of FLEET_PROFILE_TOOLSET_NAMES) {
    for (const toolName of Object.values(FLEET_PROFILE_TOOLSETS[toolset])) {
      assigned.push(toolName);
      toolsetByTool.set(toolName, toolset);
    }
  }
  const duplicates = assigned.filter((name, index) => assigned.indexOf(name) !== index);
  const unknown = assigned.filter((name) => !toolsByName.has(name));
  const assignedSet = new Set(assigned);
  const missing = toolDefs.map((tool) => tool.mcpTool).filter((name) => !assignedSet.has(name));
  if (duplicates.length || unknown.length || missing.length) {
    throw new Error(`Invalid fleet MCP tool mapping: ${JSON.stringify({
      duplicates: [...new Set(duplicates)],
      unknown,
      missing,
    })}`);
  }
  return { toolsByName, toolsetByTool };
}

/**
 * Legacy catalog fields encode lists and flags as strings. Accept native JSON
 * values from clients and convert them to what the target field expects.
 */
function coerceArgsForShape(inputShape, args) {
  const out = {};
  for (const [key, value] of Object.entries(args || {})) {
    // null means "not given" for optional fields; unknown keys are stripped by the schema.
    if (value === undefined || value === null) continue;
    const field = inputShape?.[key];
    if (!field) {
      out[key] = value;
    } else if (field.type === "string" && typeof value !== "string") {
      out[key] = typeof value === "object" ? JSON.stringify(value) : String(value);
    } else if (field.type === "number" && typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) {
      out[key] = Number(value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

function describeShape(inputShape) {
  return Object.entries(inputShape || {}).map(([name, field]) => {
    const type = field.type === "array" ? `${field.items || "string"}[]` : (Array.isArray(field.enum) ? field.enum.join("|") : field.type);
    return `${name}${field.optional ? "?" : ""}: ${type}${field.description ? ` — ${field.description}` : ""}`;
  });
}

function formatValidationError(toolName, inputShape, error) {
  const issues = Array.isArray(error?.issues)
    ? error.issues.map((issue) => `${issue.path?.join(".") || "(args)"}: ${issue.message}`)
    : [String(error?.message || error)];
  return [
    `Error: invalid arguments for ${toolName}.`,
    ...issues.map((line) => `- ${line}`),
    "Expected:",
    ...describeShape(inputShape).map((line) => `  ${line}`),
  ].join("\n");
}

function createCatalogInvoker(toolsByName, deps) {
  const handlers = new Map();
  const schemas = new Map();
  return async function invoke(toolName, rawArgs) {
    const toolDef = toolsByName.get(toolName);
    if (!toolDef) return textResult(`Error: unknown Netcatty tool "${toolName}".`, true);
    let schema = schemas.get(toolName);
    if (!schema) {
      schema = buildZodSchema(toolDef.inputShape);
      schemas.set(toolName, schema);
    }
    const coerced = coerceArgsForShape(toolDef.inputShape, rawArgs);
    const parsed = await schema.safeParseAsync(coerced);
    if (!parsed.success) {
      return textResult(formatValidationError(toolName, toolDef.inputShape, parsed.error), true);
    }
    let handler = handlers.get(toolName);
    if (!handler) {
      handler = createToolHandler(toolDef, deps);
      handlers.set(toolName, handler);
    }
    return handler(parsed.data);
  };
}

function splitWrapperArgs(input) {
  const { action, args, ...rest } = input || {};
  const nested = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  return { action, toolArgs: { ...rest, ...nested } };
}

function wrapperDescription(toolset) {
  const actions = Object.keys(FLEET_PROFILE_TOOLSETS[toolset]);
  return `Netcatty ${toolset.replace("_", " ")} tools. action: ${actions.join("|")}|help. Pass the action's args at top level or in args (same fields as the matching catalog tool); help lists them.`;
}

function wrapperHelp(toolset, toolsByName) {
  const lines = [];
  for (const [action, toolName] of Object.entries(FLEET_PROFILE_TOOLSETS[toolset])) {
    const shape = toolsByName.get(toolName)?.inputShape;
    const fields = describeShape(shape).map((line) => line.split(" — ")[0]);
    lines.push(`${action} (${toolName}): ${fields.length ? fields.join(", ") : "no args"}`);
  }
  return lines.join("\n");
}

function registerTool(server, name, description, inputSchema, annotations, handler) {
  return server.registerTool(name, { description, inputSchema, annotations }, handler);
}

/**
 * Register the fleet profile. Returns the eager tool names and a `loadToolset`
 * helper (used by the loader and by tests).
 */
function registerFleetMcpTools(server, deps, toolDefs = listMcpTools()) {
  const { toolsByName } = buildFleetProfileCatalog(toolDefs);
  const invoke = createCatalogInvoker(toolsByName, deps);
  const loadedToolsets = new Set();

  for (const toolName of FLEET_TOOL_NAMES) {
    const toolDef = toolsByName.get(toolName);
    const handler = createToolHandler(toolDef, deps);
    registerTool(
      server,
      toolName,
      FLEET_TOOL_DESCRIPTIONS[toolName],
      buildEagerShape(toolName, toolDef.inputShape),
      FLEET_TOOL_ANNOTATIONS[toolName],
      (args) => handler(args || {}),
    );
  }

  function registerWrapper(toolset) {
    const actions = Object.keys(FLEET_PROFILE_TOOLSETS[toolset]);
    const readOnly = READ_ONLY_TOOLSETS.has(toolset);
    registerTool(
      server,
      toolset,
      wrapperDescription(toolset),
      z.object({
        action: z.enum([...actions, HELP_ACTION]).describe("Operation to run; help lists each action's args."),
        args: z.record(z.string(), z.unknown()).optional().describe("Arguments for the action (may also be given at top level)."),
      }).passthrough(),
      {
        readOnlyHint: readOnly,
        destructiveHint: !readOnly,
        idempotentHint: false,
        openWorldHint: !readOnly,
      },
      async (input) => {
        const { action, toolArgs } = splitWrapperArgs(input);
        if (action === HELP_ACTION) return textResult(wrapperHelp(toolset, toolsByName));
        const toolName = FLEET_PROFILE_TOOLSETS[toolset][action];
        if (!toolName) {
          return textResult(`Error: unknown ${toolset} action "${action}". Valid: ${actions.join(", ")}.`, true);
        }
        return invoke(toolName, toolArgs);
      },
    );
  }

  function loadToolset(toolset) {
    const requested = toolset === "all" ? FLEET_PROFILE_TOOLSET_NAMES : [toolset];
    const newlyLoaded = [];
    const alreadyLoaded = [];
    for (const name of requested) {
      if (!FLEET_PROFILE_TOOLSETS[name]) continue;
      if (loadedToolsets.has(name)) {
        alreadyLoaded.push(name);
        continue;
      }
      registerWrapper(name);
      loadedToolsets.add(name);
      newlyLoaded.push(name);
    }
    return { newlyLoaded, alreadyLoaded };
  }

  registerTool(
    server,
    FLEET_LOADER_NAME,
    LOADER_DESCRIPTION,
    { toolset: z.enum(FLEET_LOADABLE_TOOLSET_NAMES).describe("Tool category to load") },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ toolset }) => {
      const { newlyLoaded, alreadyLoaded } = loadToolset(toolset);
      return textResult(JSON.stringify({
        toolset,
        newlyLoaded,
        alreadyLoaded,
        actions: Object.fromEntries([...newlyLoaded, ...alreadyLoaded]
          .map((name) => [name, Object.keys(FLEET_PROFILE_TOOLSETS[name])])),
        hint: `If the new tools are not visible, use ${FLEET_CALL_NAME} with the catalog tool name.`,
      }));
    },
  );

  registerTool(
    server,
    FLEET_CALL_NAME,
    CALL_DESCRIPTION,
    {
      tool: z.string().describe("Catalog tool name, e.g. terminal_execute or vault_hosts_list."),
      args: z.record(z.string(), z.unknown()).optional().describe("Tool arguments as a JSON object."),
    },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    async ({ tool, args }) => {
      const name = typeof tool === "string" ? tool.trim() : "";
      if (!toolsByName.has(name)) {
        const groups = FLEET_PROFILE_TOOLSET_NAMES
          .map((toolset) => `${toolset}: ${Object.values(FLEET_PROFILE_TOOLSETS[toolset]).join(", ")}`);
        return textResult([
          `Error: unknown Netcatty tool "${name}". Valid tools:`,
          `fleet: ${FLEET_TOOL_NAMES.join(", ")}`,
          ...groups,
        ].join("\n"), true);
      }
      return invoke(name, args && typeof args === "object" && !Array.isArray(args) ? args : {});
    },
  );

  return {
    initialToolNames: [...FLEET_TOOL_NAMES, FLEET_LOADER_NAME, FLEET_CALL_NAME],
    loadToolset,
    loadedToolsets,
  };
}

function resolveMcpToolProfile(env = process.env) {
  return env.NETCATTY_MCP_PROFILE === "fleet" ? "fleet" : "standard";
}

module.exports = {
  FLEET_CALL_NAME,
  FLEET_LOADABLE_TOOLSET_NAMES,
  FLEET_LOADER_NAME,
  FLEET_PROFILE_TOOLSETS,
  FLEET_PROFILE_TOOLSET_NAMES,
  FLEET_TOOL_ANNOTATIONS,
  FLEET_TOOL_DESCRIPTIONS,
  FLEET_TOOL_NAMES,
  buildFleetProfileCatalog,
  coerceArgsForShape,
  registerFleetMcpTools,
  resolveMcpToolProfile,
};
