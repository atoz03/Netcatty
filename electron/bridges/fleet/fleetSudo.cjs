"use strict";

/**
 * Fleet sudo support.
 *
 * The remote command is wrapped so that:
 * - an already-root login runs it directly;
 * - otherwise `sudo -S -p '<P:S>'` runs it, where S is a random 128-bit token.
 * The inner shell prints the ready sentinel `<R:S>` on stderr once sudo has
 * authenticated, so the local state machine knows exactly when the command
 * (and not sudo) owns stdin.
 *
 * The stored password is written at most once, only after sudo printed the
 * prompt sentinel. NOPASSWD rules, cached sudo timestamps and root logins never
 * see the password. User stdin is held back until the ready sentinel, so it can
 * never be consumed by sudo as a password. The password is scrubbed from all
 * output and never logged or returned.
 */

const crypto = require("node:crypto");

const SUDO_STATUS = Object.freeze({
  SUDO_FAILED: "sudo_failed",
  SUDO_PASSWORD_REQUIRED: "sudo_password_required",
});

const MIN_SCRUB_LENGTH = 4;
const REDACTED = "[REDACTED]";
// Fallback for hosts whose sudoers overrides -p (passprompt_override / SUDO_PROMPT).
const GENERIC_SUDO_PROMPT_RE = /^(?:\[sudo\] password for .*|password):\s*$/i;
const MAX_FAILURE_MESSAGE_CHARS = 600;

function createSudoSentinel(randomBytes = crypto.randomBytes) {
  const token = randomBytes(16).toString("hex");
  return Object.freeze({
    token,
    prompt: `<P:${token}>`,
    ready: `<R:${token}>`,
  });
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

/**
 * Build the remote command that runs `command` as root.
 * Single line on purpose: csh/tcsh login shells reject newlines inside quotes.
 */
function buildSudoCommand(command, sentinel) {
  const readyLine = `printf '%s\\n' ${shellQuote(sentinel.ready)} >&2`;
  const inner = `${readyLine}; exec sh -c "$1"`;
  const script = [
    `if [ "$(id -u 2>/dev/null)" = 0 ]; then ${readyLine}; exec sh -c "$1"; fi`,
    `exec sudo -S -p ${shellQuote(sentinel.prompt)} -- sh -c ${shellQuote(inner)} sh "$1"`,
  ].join("; ");
  return `sh -c ${shellQuote(script)} sh ${shellQuote(command)}`;
}

function longestOverlap(text, secret, fromStart) {
  // Longest prefix/suffix of `secret` (>= MIN_SCRUB_LENGTH chars, shorter than the secret)
  // that sits at the end (fromStart=false) or start (fromStart=true) of `text`.
  for (let length = Math.min(secret.length - 1, text.length); length >= MIN_SCRUB_LENGTH; length -= 1) {
    if (fromStart) {
      if (text.startsWith(secret.slice(secret.length - length))) return length;
    } else if (text.endsWith(secret.slice(0, length))) {
      return length;
    }
  }
  return 0;
}

/**
 * Remove every occurrence of `secret` from `text`. Partial secrets cut at the
 * text edges (ring-buffer trims, chunk splits) are removed as well.
 */
function scrubSecret(text, secret) {
  if (typeof text !== "string" || !text) return typeof text === "string" ? text : "";
  if (typeof secret !== "string" || secret.length < MIN_SCRUB_LENGTH) return text;
  let out = text.split(secret).join(REDACTED);
  const head = longestOverlap(out, secret, true);
  if (head > 0) out = REDACTED + out.slice(head);
  const tail = longestOverlap(out, secret, false);
  if (tail > 0) out = out.slice(0, out.length - tail) + REDACTED;
  return out;
}

function sentinelPrefixLength(text, sentinels) {
  let keep = 0;
  for (const sentinel of sentinels) {
    const max = Math.min(sentinel.length - 1, text.length);
    for (let length = max; length > keep; length -= 1) {
      if (text.endsWith(sentinel.slice(0, length))) {
        keep = length;
        break;
      }
    }
  }
  return keep;
}

function stripLeadingNewline(text) {
  if (text.startsWith("\r\n")) return text.slice(2);
  if (text.startsWith("\n")) return text.slice(1);
  return text;
}

/**
 * Local half of the sudo protocol for one remote command.
 *
 * @param {{
 *   sentinel: { prompt: string, ready: string },
 *   password?: string|null,
 *   pendingStdin?: string|null,
 *   writeStdin: (data: string) => void,
 *   endStdin: () => void,
 *   kill: () => void,
 * }} options
 */
function createSudoStateMachine(options) {
  const {
    sentinel,
    password = null,
    pendingStdin = null,
    writeStdin,
    endStdin,
    kill,
  } = options;
  let state = "awaiting";
  let promptCount = 0;
  let wrotePassword = false;
  let failure = null;
  let carry = "";
  let preReadyText = "";
  let genericPromptAt = -1;

  function fail(status, message) {
    if (state !== "awaiting") return;
    state = "failed";
    failure = { status, message };
    try {
      kill();
    } catch {
      // The channel may already be gone.
    }
  }

  function handlePrompt() {
    promptCount += 1;
    if (promptCount > 1) {
      fail(SUDO_STATUS.SUDO_FAILED, "sudo rejected the stored password (asked again after it was sent).");
      return;
    }
    if (typeof password !== "string" || password.length === 0) {
      fail(
        SUDO_STATUS.SUDO_PASSWORD_REQUIRED,
        "sudo asked for a password, but no login password is saved for this host. Save it in the vault or allow NOPASSWD sudo.",
      );
      return;
    }
    wrotePassword = true;
    writeStdin(`${password}\n`);
  }

  function becomeReady() {
    state = "ready";
    if (typeof pendingStdin === "string" && pendingStdin.length > 0) writeStdin(pendingStdin);
    endStdin();
  }

  /** @returns {string} stderr text that belongs to the user command (scrubbed). */
  function processStderr(chunk) {
    const data = typeof chunk === "string" ? chunk : String(chunk ?? "");
    if (state === "ready") return scrubSecret(data, password);
    if (state === "failed") {
      preReadyText += data;
      return "";
    }
    let text = carry + data;
    carry = "";
    while (state === "awaiting") {
      const promptIndex = text.indexOf(sentinel.prompt);
      const readyIndex = text.indexOf(sentinel.ready);
      if (promptIndex === -1 && readyIndex === -1) {
        const keep = sentinelPrefixLength(text, [sentinel.prompt, sentinel.ready]);
        preReadyText += text.slice(0, text.length - keep);
        carry = text.slice(text.length - keep);
        const lastLine = preReadyText.slice(preReadyText.lastIndexOf("\n") + 1).slice(-200);
        if (genericPromptAt !== preReadyText.length && GENERIC_SUDO_PROMPT_RE.test(lastLine)) {
          genericPromptAt = preReadyText.length;
          handlePrompt();
        }
        return "";
      }
      if (readyIndex !== -1 && (promptIndex === -1 || readyIndex < promptIndex)) {
        preReadyText += text.slice(0, readyIndex);
        const rest = stripLeadingNewline(text.slice(readyIndex + sentinel.ready.length));
        becomeReady();
        return scrubSecret(rest, password);
      }
      preReadyText += text.slice(0, promptIndex);
      text = text.slice(promptIndex + sentinel.prompt.length);
      handlePrompt();
    }
    if (state === "failed") preReadyText += text;
    return "";
  }

  function processStdout(chunk) {
    const data = typeof chunk === "string" ? chunk : String(chunk ?? "");
    return scrubSecret(data, password);
  }

  /** Called on a timeout while still authenticating. */
  function timeout() {
    fail(SUDO_STATUS.SUDO_FAILED, "sudo did not finish authentication in time (unexpected prompt or slow PAM).");
  }

  /**
   * Final status once the remote process exited.
   * @returns {null | { status: string, message: string }} null when sudo succeeded
   */
  function finish(exitCode) {
    if (failure) return failure;
    if (state === "ready") return null;
    const details = scrubSecret(preReadyText.trim(), password).slice(-MAX_FAILURE_MESSAGE_CHARS);
    failure = {
      status: SUDO_STATUS.SUDO_FAILED,
      message: details
        ? `sudo failed before running the command: ${details}`
        : `sudo failed before running the command (exit ${exitCode ?? "unknown"}).`,
    };
    state = "failed";
    return failure;
  }

  return {
    processStderr,
    processStdout,
    timeout,
    finish,
    get state() {
      return state;
    },
    get promptCount() {
      return promptCount;
    },
    get wrotePassword() {
      return wrotePassword;
    },
    get failure() {
      return failure;
    },
  };
}

module.exports = {
  MIN_SCRUB_LENGTH,
  REDACTED,
  SUDO_STATUS,
  buildSudoCommand,
  createSudoSentinel,
  createSudoStateMachine,
  scrubSecret,
  shellQuote,
};
