"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const { createFleetFiles, groupFileResults } = require("./fleetFiles.cjs");
const { FLEET_STATUS } = require("./fleetResults.cjs");
const { scrubSecret } = require("./fleetSudo.cjs");

const DIR = 0o040755;
const FILE = 0o100644;

/** In-memory SFTP over `{ [path]: { mode, data?, entries? } }`. */
function createFakeSftp(files, calls, hooks = {}) {
  const handles = new Map();
  let nextHandle = 1;
  const fail = (cb, code, message) => setImmediate(() => cb(Object.assign(new Error(message), { code })));
  return {
    closed: false,
    readdir(path, cb) {
      calls.push(["readdir", path]);
      if (hooks.hang) return;
      const node = files[path];
      if (!node) return fail(cb, 2, path);
      if (node.denied) return fail(cb, 3, path);
      setImmediate(() => cb(null, Object.entries(node.entries || {}).map(([filename, child]) => ({
        filename,
        attrs: { mode: child.mode, size: child.data ? Buffer.byteLength(child.data) : 0, mtime: 1_700_000_000 },
      }))));
    },
    stat(path, cb) {
      calls.push(["stat", path]);
      const node = files[path];
      if (!node) return fail(cb, 2, path);
      setImmediate(() => cb(null, {
        mode: node.mode,
        size: node.data ? Buffer.from(node.data).length : 0,
        uid: 0,
        gid: 0,
        mtime: 1_700_000_000,
      }));
    },
    open(path, flags, cb) {
      calls.push(["open", path, flags]);
      const handle = Buffer.from([nextHandle++]);
      handles.set(handle.toString("hex"), Buffer.from(files[path].data));
      setImmediate(() => cb(null, handle));
    },
    read(handle, buffer, offset, length, position, cb) {
      const data = handles.get(handle.toString("hex"));
      // Serve at most 7 bytes per call to exercise the read loop.
      const count = Math.max(0, Math.min(length, 7, data.length - position));
      data.copy(buffer, offset, position, position + count);
      setImmediate(() => cb(null, count));
    },
    close(handle, cb) {
      calls.push(["close-handle"]);
      handles.delete(handle.toString("hex"));
      setImmediate(() => cb(null));
    },
    writeFile(path, buffer, options, cb) {
      calls.push(["writeFile", path, buffer.toString("utf8"), options]);
      files[path] = { mode: FILE | (options.mode ?? 0o644), data: buffer };
      setImmediate(() => cb(null));
    },
    chmod(path, mode, cb) {
      calls.push(["chmod", path, mode]);
      setImmediate(() => cb(null));
    },
  };
}

function setup({ hosts, sudoPasswords = {}, connectSudoSftp, hooks = {} }) {
  const calls = [];
  const closed = [];
  const leases = { active: 0 };
  const service = {
    async withHostTransport(hostId, signal, fn) {
      if (!hosts[hostId]) {
        const error = new Error("No connection plan is loaded for this host.");
        error.fleetStatus = FLEET_STATUS.ERROR;
        throw error;
      }
      leases.active += 1;
      try {
        const password = sudoPasswords[hostId] ?? null;
        return await fn({
          transport: { conn: { hostId } },
          plan: {
            getSudoPassword: () => password,
            scrub: (text) => scrubSecret(text, `secret-${hostId}`),
          },
        });
      } finally {
        leases.active -= 1;
      }
    },
    drainHostKeyRecords: () => [],
  };
  const files = createFleetFiles({
    service,
    openSftp: async (conn) => {
      calls.push(["openSftp", conn.hostId]);
      return createFakeSftp(hosts[conn.hostId], calls, hooks);
    },
    closeSftp: (channel) => {
      channel.closed = true;
      closed.push(channel);
    },
    connectSudoSftp,
  });
  return { files, calls, closed, leases };
}

const sameTree = () => ({
  "/etc": { mode: DIR, entries: { "hosts": { mode: FILE, data: "127.0.0.1 localhost\n" }, "ssh": { mode: DIR } } },
  "/etc/hosts": { mode: FILE, data: "127.0.0.1 localhost\n" },
  "/root": { mode: DIR, denied: true, entries: {} },
});

test("ls groups identical listings and sorts entries", async () => {
  const { files, closed } = setup({
    hosts: {
      a: sameTree(),
      b: sameTree(),
      c: { "/etc": { mode: DIR, entries: { "motd": { mode: FILE, data: "hi" } } } },
    },
  });
  const result = await files.run({
    action: "ls",
    path: "/etc",
    hostIds: ["a", "b", "c"],
    hostMeta: [{ hostId: "a", label: "web-a" }, { hostId: "b", label: "web-b" }, { hostId: "c", label: "db" }],
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.summary, { total: 3, ok: 3 });
  assert.equal(result.groups.length, 2);
  assert.deepEqual(result.groups[0].hosts, ["web-a", "web-b"]);
  assert.deepEqual(result.groups[0].entries.map((entry) => [entry.name, entry.type, entry.mode]), [
    ["hosts", "file", "0644"],
    ["ssh", "dir", "0755"],
  ]);
  assert.equal(closed.length, 3, "every SFTP channel is closed");
});

test("stat and read return metadata and utf8 content with secrets scrubbed", async () => {
  const { files } = setup({
    hosts: { a: { "/app/.env": { mode: FILE, data: "TOKEN=secret-a\nNAME=demo\n" } } },
  });
  const stat = await files.run({ action: "stat", path: "/app/.env", hostIds: ["a"] });
  assert.deepEqual(stat.groups[0], {
    status: "ok",
    hostCount: 1,
    hosts: ["a"],
    type: "file",
    size: 25,
    mode: "0644",
    uid: 0,
    gid: 0,
    mtime: new Date(1_700_000_000 * 1000).toISOString(),
  });
  const read = await files.run({ action: "read", path: "/app/.env", hostIds: ["a"] });
  assert.equal(read.groups[0].encoding, "utf8");
  assert.equal(read.groups[0].content, "TOKEN=[REDACTED]\nNAME=demo\n");
  const head = await files.run({ action: "read", path: "/app/.env", hostIds: ["a"], maxBytes: 10 });
  assert.equal(head.groups[0].content, "TOKEN=[REDACTED]");
  assert.equal(head.groups[0].truncated, true);
});

test("binary files are returned as base64 and directories are refused for read", async () => {
  const { files } = setup({
    hosts: { a: { "/bin/tool": { mode: FILE, data: Buffer.from([0x7f, 0x45, 0x00, 0x01]) }, "/etc": { mode: DIR } } },
  });
  const read = await files.run({ action: "read", path: "/bin/tool", hostIds: ["a"] });
  assert.equal(read.groups[0].encoding, "base64");
  assert.equal(read.groups[0].content, Buffer.from([0x7f, 0x45, 0x00, 0x01]).toString("base64"));
  const dir = await files.run({ action: "read", path: "/etc", hostIds: ["a"] });
  assert.equal(dir.groups[0].status, FLEET_STATUS.ERROR);
  assert.match(dir.groups[0].error, /is a directory/);
});

test("write sends content with an optional octal mode and returns only byte counts", async () => {
  const hosts = { a: {}, b: {} };
  const { files, calls } = setup({ hosts });
  const result = await files.run({ action: "write", path: "/etc/motd", content: "hello\n", mode: "0640", hostIds: ["a", "b"] });
  assert.deepEqual(result.groups, [{ status: "ok", hostCount: 2, hosts: ["a", "b"], bytes: 6 }]);
  const writes = calls.filter(([kind]) => kind === "writeFile");
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[0], ["writeFile", "/etc/motd", "hello\n", { mode: 0o640 }]);
  assert.deepEqual(calls.filter(([kind]) => kind === "chmod")[0], ["chmod", "/etc/motd", 0o640]);
  const b64 = await files.run({ action: "write", path: "/tmp/x", content: Buffer.from("bin").toString("base64"), encoding: "base64", hostIds: ["a"] });
  assert.equal(b64.groups[0].bytes, 3);
});

test("sudo uses the sudo SFTP helper with the stored password and maps failures", async () => {
  const sudoCalls = [];
  const { files, calls } = setup({
    hosts: { ok: { "/root": { mode: DIR, entries: {} } }, bad: {}, nopw: {} },
    sudoPasswords: { ok: "secret-ok", bad: "secret-bad" },
    connectSudoSftp: async (conn, password) => {
      sudoCalls.push([conn.hostId, password]);
      if (conn.hostId === "ok") return createFakeSftp({ "/root": { mode: DIR, entries: {} } }, []);
      throw new Error(`sudo: authentication failure for ${password || "<none>"}`);
    },
  });
  const result = await files.run({ action: "ls", path: "/root", sudo: true, hostIds: ["ok", "bad", "nopw"] });
  const byHost = (host) => result.groups.find((group) => group.hosts.includes(host));
  assert.equal(byHost("ok").status, FLEET_STATUS.OK);
  assert.equal(byHost("bad").status, FLEET_STATUS.SUDO_FAILED);
  assert.equal(byHost("nopw").status, FLEET_STATUS.SUDO_PASSWORD_REQUIRED);
  assert.equal(JSON.stringify(result).includes("secret-bad"), false, "sudo errors are scrubbed");
  assert.deepEqual(sudoCalls, [["ok", "secret-ok"], ["bad", "secret-bad"], ["nopw", ""]]);
  assert.equal(calls.some(([kind]) => kind === "openSftp"), false, "sudo never opens a plain SFTP channel");

  const { files: noHelper } = setup({ hosts: { a: {} } });
  const unsupported = await noHelper.run({ action: "stat", path: "/root", sudo: true, hostIds: ["a"] });
  assert.equal(unsupported.groups[0].status, FLEET_STATUS.UNSUPPORTED);
});

test("missing paths, permission errors and missing plans are reported per host", async () => {
  const { files } = setup({ hosts: { a: sameTree() } });
  const result = await files.run({ action: "ls", path: "/root", hostIds: ["a", "ghost"] });
  const byHost = (host) => result.groups.find((group) => group.hosts.includes(host));
  assert.match(byHost("a").error, /Permission denied \(use sudo: true/);
  assert.match(byHost("ghost").error, /No connection plan/);
  const missing = await files.run({ action: "stat", path: "/nope", hostIds: ["a"] });
  assert.match(missing.groups[0].error, /No such file or directory/);
  const skipped = await files.run({
    action: "stat",
    path: "/etc/hosts",
    hostIds: ["a"],
    skipped: [{ hostId: "t", label: "telnet-box", status: FLEET_STATUS.UNSUPPORTED, error: "Telnet." }],
  });
  assert.equal(skipped.summary.unsupported, 1);
});

test("invalid requests are rejected before touching any host", async () => {
  const { files, calls } = setup({ hosts: { a: {} } });
  const cases = [
    [{ action: "rm", path: "/", hostIds: ["a"] }, "INVALID_ARGUMENT"],
    [{ action: "ls", path: " ", hostIds: ["a"] }, "INVALID_ARGUMENT"],
    [{ action: "ls", path: "/etc\u0000x", hostIds: ["a"] }, "INVALID_ARGUMENT"],
    [{ action: "write", path: "/x", content: "y", mode: "999", hostIds: ["a"] }, "INVALID_ARGUMENT"],
    [{ action: "write", path: "/x", hostIds: ["a"] }, "INVALID_ARGUMENT"],
    [{ action: "ls", path: "/", hostIds: [] }, "NO_TARGETS"],
  ];
  for (const [payload, code] of cases) {
    assert.equal((await files.run(payload)).code, code, JSON.stringify(payload));
  }
  assert.deepEqual(calls, []);
});

test("cancelAll interrupts in-flight SFTP requests for the requested owner only", async () => {
  const { files, closed, leases } = setup({ hosts: { a: sameTree() }, hooks: { hang: true } });
  const external = files.run({ action: "ls", path: "/etc", hostIds: ["a"], owner: "__external_mcp__" });
  const chat = files.run({ action: "ls", path: "/etc", hostIds: ["a"], owner: "chat-1" });
  for (let i = 0; i < 20 && leases.active < 2; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(leases.active, 2);
  assert.deepEqual(files.cancelAll("External MCP was disabled.", { owner: "__external_mcp__" }), { ok: true, cancelledRequests: 1 });
  const cancelled = await external;
  assert.equal(cancelled.groups[0].status, FLEET_STATUS.CANCELLED);
  assert.equal(closed.length, 1, "the stuck channel was closed");
  assert.deepEqual(files.cancelAll("everything", {}), { ok: true, cancelledRequests: 1 });
  assert.equal((await chat).groups[0].status, FLEET_STATUS.CANCELLED);
});

test("file result grouping keeps large reads under the response budget", () => {
  const entries = Array.from({ length: 30 }, (_, i) => ({
    hostId: `h${i}`,
    status: "ok",
    data: { encoding: "utf8", content: `${i}${"q".repeat(20_000)}`, bytes: 20_001, size: 20_001 },
  }));
  const result = groupFileResults("read", entries, 16 * 1024);
  assert.ok(JSON.stringify(result.groups).length <= 16 * 1024);
  assert.ok(result.groups.every((group) => group.truncated), "each cut group says so");
  assert.equal(result.summary.ok, 30);

  const huge = Array.from({ length: 400 }, (_, i) => ({ hostId: `host-with-a-long-name-${i}`, status: "error", error: `failure ${i % 3}` }));
  const shrunk = groupFileResults("stat", huge, 4 * 1024);
  assert.equal(shrunk.responseTruncated, true);
  assert.ok(shrunk.groups.every((group) => group.hosts.length < group.hostCount && group.moreHosts > 0));
});
