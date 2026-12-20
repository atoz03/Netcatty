"use strict";

const NETCATTY_MCP_SERVER_INSTRUCTIONS =
  "Call get_environment first; external MCP sees only AI tabs. Select by label or hostname and pass sessionId. Never use the local shell for Netcatty commands. No match? Use vault_hosts_list and host_open. 15 core tools start loaded. Use load_netcatty_tools: sessions, terminal_bulk, fleet, attachments, sftp_advanced, vault_hosts, vault_notes, snippets, scripts, portforward, or all. For disconnected in-scope sessions, load sessions; use session_reconnect/session_recover instead of host_open (creates a new tab).";

/** External MCP Fleet Mode profile (fleet_* tools eager, everything else on demand). */
const NETCATTY_FLEET_MCP_SERVER_INSTRUCTIONS =
  "Fleet mode: operate vault SSH hosts headlessly, no tabs. Preview targets with fleet_hosts (hosts, group, tags, query, all, exclude), run commands with fleet_exec (sudo:true uses stored passwords; poll long runs with fleet_job) and read or write files with fleet_files. Never use the local shell for remote hosts. For tab sessions, SFTP, vault, notes, scripts or port forwards call load_netcatty_tools, or netcatty_call if loaded tools do not appear.";

module.exports = { NETCATTY_FLEET_MCP_SERVER_INSTRUCTIONS, NETCATTY_MCP_SERVER_INSTRUCTIONS };
