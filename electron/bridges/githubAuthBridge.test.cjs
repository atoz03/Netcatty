const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { registerHandlers } = require("./githubAuthBridge.cjs");

function createIpcMain() {
  const handlers = new Map();
  return {
    handlers,
    handle(channel, fn) {
      handlers.set(channel, fn);
    },
  };
}

test("GitHub device flow uses electron.net.fetch when available", async () => {
  const calls = [];
  const ipcMain = createIpcMain();
  registerHandlers(ipcMain, {
    net: {
      fetch: async (url, init) => {
        calls.push({ url, method: init?.method });
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({
              device_code: "dc",
              user_code: "uc",
              verification_uri: "https://github.com/login/device",
              expires_in: 900,
              interval: 5,
            });
          },
        };
      },
    },
  });

  const start = ipcMain.handlers.get("netcatty:github:deviceFlow:start");
  const result = await start(null, { clientId: "client" });
  assert.equal(result.deviceCode, "dc");
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /github\.com\/login\/device\/code/);
});

test("GitHub Gist raw content uses the main process without renderer CORS", async () => {
  const calls = [];
  const ipcMain = createIpcMain();
  registerHandlers(ipcMain, {
    net: {
      fetch: async (url, init) => {
        calls.push({ url, headers: init?.headers });
        return {
          ok: true,
          status: 200,
          async text() {
            return '{"payload":"full"}';
          },
        };
      },
    },
  });

  const download = ipcMain.handlers.get("netcatty:github:gistRawContent");
  const result = await download(null, {
    accessToken: "token",
    rawUrl: "https://gist.githubusercontent.com/u/gist/raw/file.json",
  });
  assert.equal(result, '{"payload":"full"}');
  assert.deepEqual(calls, [{
    url: "https://gist.githubusercontent.com/u/gist/raw/file.json",
    headers: {
      Authorization: "Bearer token",
      Accept: "application/vnd.github.raw",
    },
  }]);
});

test("GitHub Gist raw content rejects URLs outside the raw host", async () => {
  const ipcMain = createIpcMain();
  registerHandlers(ipcMain, {
    net: { fetch: async () => { throw new Error("must not fetch"); } },
  });

  const download = ipcMain.handlers.get("netcatty:github:gistRawContent");
  await assert.rejects(
    download(null, {
      accessToken: "token",
      rawUrl: "https://example.com/steal",
    }),
    /gist\.githubusercontent\.com/,
  );
});

const DEFAULT_CLIENT_ID = "Ov23liA166BxTuTPgIYt";
const CLIENT_ID_ENV = "VITE_SYNC_GITHUB_CLIENT_ID";

/** Fresh bridge with a known build env; `sent` collects the client_id of each request. */
function loadDeviceFlow(t, envClientId) {
  const modulePath = require.resolve("./githubAuthBridge.cjs");
  const previous = { env: process.env[CLIENT_ID_ENV], module: require.cache[modulePath] };
  t.after(() => {
    if (previous.env === undefined) delete process.env[CLIENT_ID_ENV];
    else process.env[CLIENT_ID_ENV] = previous.env;
    require.cache[modulePath] = previous.module;
  });
  if (envClientId === undefined) delete process.env[CLIENT_ID_ENV];
  else process.env[CLIENT_ID_ENV] = envClientId;
  delete require.cache[modulePath];

  const sent = [];
  const ipcMain = createIpcMain();
  require(modulePath).registerHandlers(ipcMain, {
    net: {
      fetch: async (_url, init) => {
        sent.push(new URLSearchParams(init.body).get("client_id"));
        return { ok: true, status: 200, text: async () => "{}" };
      },
    },
  });
  return {
    sent,
    start: (payload) => ipcMain.handlers.get("netcatty:github:deviceFlow:start")(null, payload),
    poll: (payload) => ipcMain.handlers.get("netcatty:github:deviceFlow:poll")(null, { deviceCode: "dc", ...payload }),
  };
}

test("GitHub device flow falls back to the public client ID when none is given", async (t) => {
  const { start, poll, sent } = loadDeviceFlow(t, undefined);
  await start(undefined);
  for (const payload of [{}, { clientId: "" }, { clientId: " \t\n" }, { clientId: null }]) {
    await start(payload);
    await poll(payload);
  }
  assert.equal(sent.length, 9);
  assert.deepEqual([...new Set(sent)], [DEFAULT_CLIENT_ID]);
});

test("GitHub device flow respects an explicit client ID", async (t) => {
  const { start, poll, sent } = loadDeviceFlow(t, "from-env");
  await start({ clientId: "explicit" });
  await poll({ clientId: " explicit " });
  assert.deepEqual(sent, ["explicit", "explicit"]);
});

test("GitHub device flow prefers a configured client ID, unless it is blank", async (t) => {
  const configured = loadDeviceFlow(t, " from-env\n");
  await configured.start({ clientId: "" });
  await configured.poll({});
  assert.deepEqual(configured.sent, ["from-env", "from-env"]);

  const blank = loadDeviceFlow(t, "  ");
  await blank.start({ clientId: "" });
  await blank.poll({});
  assert.deepEqual(blank.sent, [DEFAULT_CLIENT_ID, DEFAULT_CLIENT_ID]);
});

test("the renderer falls back to the same public client ID", () => {
  const source = fs.readFileSync(path.join(__dirname, "../../domain/sync.ts"), "utf8");
  assert.ok(source.includes(`DEFAULT_GITHUB_CLIENT_ID = '${DEFAULT_CLIENT_ID}'`));
  assert.match(source, /GITHUB_CLIENT_ID: readBuildEnv\('VITE_SYNC_GITHUB_CLIENT_ID'\) \|\| DEFAULT_GITHUB_CLIENT_ID,/);
});
