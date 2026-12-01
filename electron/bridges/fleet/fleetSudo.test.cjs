"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  REDACTED,
  SUDO_STATUS,
  buildSudoCommand,
  createSudoSentinel,
  createSudoStateMachine,
  scrubSecret,
  shellQuote,
} = require("./fleetSudo.cjs");

const fixedBytes = (byte) => () => Buffer.alloc(16, byte);

function createHarness({ password = "s3cret-pass", pendingStdin = null } = {}) {
  const sentinel = createSudoSentinel(fixedBytes(0xab));
  const events = [];
  const machine = createSudoStateMachine({
    sentinel,
    password,
    pendingStdin,
    writeStdin: (data) => events.push(["write", data]),
    endStdin: () => events.push(["end"]),
    kill: () => events.push(["kill"]),
  });
  return { sentinel, machine, events };
}

test("sentinels carry a random 128-bit token in the prompt and ready markers", () => {
  const sentinel = createSudoSentinel(fixedBytes(0x01));
  assert.equal(sentinel.token, "01".repeat(16));
  assert.equal(sentinel.prompt, `<P:${sentinel.token}>`);
  assert.equal(sentinel.ready, `<R:${sentinel.token}>`);
  const real = [createSudoSentinel(), createSudoSentinel()];
  assert.match(real[0].token, /^[0-9a-f]{32}$/);
  assert.notEqual(real[0].token, real[1].token);
});

test("buildSudoCommand is a single line that bypasses sudo for root and uses the prompt sentinel", () => {
  const sentinel = createSudoSentinel(fixedBytes(0xcd));
  const command = buildSudoCommand("echo 'hi' && id -u", sentinel);
  assert.equal(command.includes("\n"), false);
  assert.match(command, /id -u/);
  assert.match(command, /sudo -S -p/);
  assert.ok(command.includes(sentinel.prompt));
  assert.ok(command.includes(sentinel.ready));
  assert.equal(shellQuote("it's"), "'it'\\''s'");
});

test("NOPASSWD or a cached sudo timestamp never writes the password", () => {
  const { sentinel, machine, events } = createHarness({ pendingStdin: "user-input\n" });
  assert.equal(machine.processStderr(`${sentinel.ready}\n`), "");
  assert.equal(machine.state, "ready");
  assert.equal(machine.wrotePassword, false);
  assert.deepEqual(events, [["write", "user-input\n"], ["end"]]);
  assert.equal(machine.finish(0), null);
});

test("an already-root login (ready sentinel without prompt) runs without touching sudo state", () => {
  const { sentinel, machine, events } = createHarness();
  assert.equal(machine.processStderr(`${sentinel.ready}\nwarning from command\n`), "warning from command\n");
  assert.equal(machine.promptCount, 0);
  assert.deepEqual(events, [["end"]]);
});

test("a sudo prompt gets the stored password exactly once, then stdin after the ready sentinel", () => {
  const { sentinel, machine, events } = createHarness({ pendingStdin: "payload" });
  assert.equal(machine.processStderr(sentinel.prompt), "");
  assert.deepEqual(events, [["write", "s3cret-pass\n"]], "only the password before ready");
  assert.equal(machine.state, "awaiting");
  assert.equal(machine.processStderr(`\n${sentinel.ready}\ncommand stderr`), "command stderr");
  assert.deepEqual(events, [["write", "s3cret-pass\n"], ["write", "payload"], ["end"]]);
  assert.equal(machine.wrotePassword, true);
  assert.equal(machine.finish(0), null);
});

test("sentinels split across chunks are still recognized", () => {
  const { sentinel, machine, events } = createHarness();
  const prompt = sentinel.prompt;
  assert.equal(machine.processStderr(prompt.slice(0, 5)), "");
  assert.equal(machine.processStderr(prompt.slice(5, 20)), "");
  assert.deepEqual(events, []);
  assert.equal(machine.processStderr(prompt.slice(20)), "");
  assert.deepEqual(events, [["write", "s3cret-pass\n"]]);
  const ready = sentinel.ready;
  machine.processStderr(ready.slice(0, 7));
  assert.equal(machine.state, "awaiting");
  assert.equal(machine.processStderr(`${ready.slice(7)}\nrest`), "rest");
  assert.equal(machine.state, "ready");
});

test("a second prompt means the password was rejected: kill and report sudo_failed", () => {
  const { sentinel, machine, events } = createHarness();
  machine.processStderr(sentinel.prompt);
  machine.processStderr(`\nSorry, try again.\n${sentinel.prompt}`);
  assert.equal(machine.state, "failed");
  assert.equal(events.filter(([kind]) => kind === "write").length, 1, "password is never retried");
  assert.deepEqual(events.at(-1), ["kill"]);
  const failure = machine.finish(1);
  assert.equal(failure.status, SUDO_STATUS.SUDO_FAILED);
  assert.doesNotMatch(failure.message, /s3cret-pass/);
});

test("a prompt without a stored password reports sudo_password_required and never writes", () => {
  for (const password of [null, ""]) {
    const { sentinel, machine, events } = createHarness({ password, pendingStdin: "never" });
    machine.processStderr(sentinel.prompt);
    assert.equal(machine.state, "failed");
    assert.deepEqual(events, [["kill"]]);
    assert.equal(machine.finish(1).status, SUDO_STATUS.SUDO_PASSWORD_REQUIRED);
  }
});

test("hosts that override the sudo prompt still match the generic prompt on the last line", () => {
  const { machine, events } = createHarness();
  machine.processStderr("[sudo] password for deploy: ");
  assert.deepEqual(events, [["write", "s3cret-pass\n"]]);
  // The same prompt text is not answered twice for the same output.
  machine.processStderr("");
  assert.equal(events.length, 1);
});

test("text that merely mentions a password earlier in the output is not treated as a prompt", () => {
  const { machine, events } = createHarness();
  machine.processStderr("password: \nsomething else follows\n");
  assert.deepEqual(events, []);
});

test("sudo failing before the ready sentinel reports scrubbed details", () => {
  const { machine } = createHarness();
  machine.processStderr("sudo: deploy is not in the sudoers file. s3cret-pass\n");
  const failure = machine.finish(1);
  assert.equal(failure.status, SUDO_STATUS.SUDO_FAILED);
  assert.match(failure.message, /not in the sudoers file/);
  assert.doesNotMatch(failure.message, /s3cret-pass/);
  assert.ok(failure.message.includes(REDACTED));
});

test("an authentication timeout kills the channel and reports sudo_failed", () => {
  const { machine, events } = createHarness();
  machine.timeout();
  assert.deepEqual(events, [["kill"]]);
  assert.equal(machine.finish(null).status, SUDO_STATUS.SUDO_FAILED);
  // Timeouts after ready are ignored.
  const ready = createHarness();
  ready.machine.processStderr(`${ready.sentinel.ready}\n`);
  ready.machine.timeout();
  assert.equal(ready.machine.state, "ready");
});

test("stdout and post-ready stderr never contain the password", () => {
  const { sentinel, machine } = createHarness();
  machine.processStderr(sentinel.prompt);
  machine.processStderr(`${sentinel.ready}\n`);
  assert.equal(machine.processStdout("echo s3cret-pass done"), `echo ${REDACTED} done`);
  assert.equal(machine.processStderr("leak: s3cret-pass\n"), `leak: ${REDACTED}\n`);
});

test("scrubSecret removes full and edge-truncated secrets but ignores very short ones", () => {
  assert.equal(scrubSecret("a hunter22 b hunter22", "hunter22"), `a ${REDACTED} b ${REDACTED}`);
  assert.equal(scrubSecret("tail: hunt", "hunter22"), `tail: ${REDACTED}`);
  assert.equal(scrubSecret("er22 head", "hunter22"), `${REDACTED} head`);
  assert.equal(scrubSecret("abc abc", "abc"), "abc abc", "secrets under 4 chars are not scrubbed");
  assert.equal(scrubSecret("plain text", null), "plain text");
  assert.equal(scrubSecret(undefined, "hunter22"), "");
});

const FAKE_SUDO = `#!/bin/sh
prompt=""
while [ $# -gt 0 ]; do
  case "$1" in
    -S) shift ;;
    -p) prompt="$2"; shift 2 ;;
    --) shift; break ;;
    *) break ;;
  esac
done
if [ -n "$FAKE_SUDO_PASSWORD" ]; then
  tries=0
  while [ $tries -lt 3 ]; do
    printf '%s' "$prompt" >&2
    IFS= read -r pw || exit 1
    if [ "$pw" = "$FAKE_SUDO_PASSWORD" ]; then exec "$@"; fi
    echo "Sorry, try again." >&2
    tries=$((tries + 1))
  done
  exit 1
fi
exec "$@"
`;

function runWrapped({ command, password, sudoPassword, stdin }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "netcatty-fleet-sudo-"));
  fs.writeFileSync(path.join(dir, "sudo"), FAKE_SUDO, { mode: 0o755 });
  const sentinel = createSudoSentinel();
  const remote = buildSudoCommand(command, sentinel);
  const child = spawn("sh", ["-c", remote], {
    env: {
      ...process.env,
      PATH: `${dir}:${process.env.PATH}`,
      ...(sudoPassword ? { FAKE_SUDO_PASSWORD: sudoPassword } : {}),
    },
  });
  const machine = createSudoStateMachine({
    sentinel,
    password,
    pendingStdin: stdin,
    writeStdin: (data) => child.stdin.write(data),
    endStdin: () => child.stdin.end(),
    kill: () => child.kill("SIGKILL"),
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += machine.processStdout(chunk.toString("utf8")); });
  child.stderr.on("data", (chunk) => { stderr += machine.processStderr(chunk.toString("utf8")); });
  return new Promise((resolve) => {
    child.on("close", (code) => {
      fs.rmSync(dir, { recursive: true, force: true });
      resolve({ code, stdout, stderr, failure: machine.finish(code), machine });
    });
  });
}

const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
const shellSkip = process.platform === "win32" ? "needs a POSIX shell" : isRoot ? "runs as root (sudo is bypassed)" : false;

test("wrapper end to end: sudo prompt answered once, stdin reaches the command, output scrubbed", { skip: shellSkip }, async () => {
  const result = await runWrapped({
    command: "read line; echo \"got:$line\"; echo 'it''s done'; echo err >&2",
    password: "pw-1234",
    sudoPassword: "pw-1234",
    stdin: "hello\n",
  });
  assert.equal(result.code, 0);
  assert.equal(result.failure, null);
  assert.equal(result.machine.wrotePassword, true);
  assert.equal(result.stdout, "got:hello\nits done\n");
  assert.equal(result.stderr, "err\n");
});

test("wrapper end to end: NOPASSWD sudo never receives the password", { skip: shellSkip }, async () => {
  const result = await runWrapped({ command: "cat", password: "pw-1234", stdin: "data-only\n" });
  assert.equal(result.code, 0);
  assert.equal(result.machine.wrotePassword, false);
  assert.equal(result.stdout, "data-only\n", "stdin is the user's data, not the password");
});

test("wrapper end to end: a wrong stored password fails fast with sudo_failed", { skip: shellSkip }, async () => {
  const result = await runWrapped({ command: "echo never", password: "wrong-pw", sudoPassword: "right-pw" });
  assert.equal(result.failure.status, SUDO_STATUS.SUDO_FAILED);
  assert.equal(result.stdout, "");
});

test("wrapper end to end: a missing stored password reports sudo_password_required", { skip: shellSkip }, async () => {
  const result = await runWrapped({ command: "echo never", password: null, sudoPassword: "right-pw" });
  assert.equal(result.failure.status, SUDO_STATUS.SUDO_PASSWORD_REQUIRED);
  assert.equal(result.stdout, "");
});
