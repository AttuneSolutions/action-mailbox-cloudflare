/**
 * action-mailbox-cloudflare
 *
 * A Cloudflare Email Worker that relays inbound email, verbatim, to a Rails
 * application's Action Mailbox *relay* ingress.
 *
 *   Internet -> Cloudflare MX -> Email Worker -> HTTPS POST -> Rails relay ingress
 *
 * The Worker is intentionally dumb: receive, relay raw, report success/failure.
 * All routing and business logic belongs in the Rails app's mailbox classes.
 *
 * The one edit it makes to the message is stamping the envelope recipient into
 * an `X-Original-To` header at the top of the header block. The relay ingress
 * reads only the request body, so an HTTP header cannot carry the recipient to
 * Rails; and for a bcc'd, alias-expanded or list-expanded message the envelope
 * recipient appears nowhere else in the message at all.
 */

const VERSION = "1.0.0";
const USER_AGENT = `action-mailbox-cloudflare/${VERSION}`;

const MAX_ATTEMPTS = 3;
const BACKOFF_BASE_MS = 200;

/** Statuses the relay ingress uses to signal a permanently undeliverable message. */
const PERMANENT_STATUSES = new Set([401, 415]);

/**
 * Headers a receiving app might trust as the delivery address, and which a
 * sender must therefore never be allowed to supply: an inbound copy would
 * outrank, or sit alongside, the envelope recipient we stamp on.
 */
const UNTRUSTED_RECIPIENT_HEADER = /^(?:x-original-to|delivered-to)[ \t]*:/i;

export default {
  async email(message, env) {
    const log = createLogger(env);

    // Message-ID is the join key between these logs and the Rails app:
    // ActionMailbox::InboundEmail records it as `message_id`.
    const messageId = safeHeader(message, "message-id");
    const context = { message_id: messageId, ...addressFields(message, env) };

    // Misconfiguration is not the sender's fault. Throw (transient) so mail
    // queues until the operator fixes it, rather than bouncing. In particular a
    // missing INGRESS_PASSWORD would otherwise reach Rails as an empty password,
    // come back 401, and permanently bounce every message — which is the most
    // likely failure mode on a fresh deploy.
    const missing = [];
    if (!env.INGRESS_URL) missing.push("INGRESS_URL");
    if (!env.INGRESS_PASSWORD) missing.push("INGRESS_PASSWORD");
    if (missing.length > 0) {
      const reason = `${missing.join(" and ")} not configured`;
      log("error", { event: "config_error", reason, ...context });
      throw new Error(
        `${reason}. Set the INGRESS_URL var and run: wrangler secret put INGRESS_PASSWORD`
      );
    }
    const ingressUrl = env.INGRESS_URL;

    // message.raw is a ReadableStream that can only be consumed once. Buffer it
    // up front so the same bytes can be re-sent on every retry attempt.
    const raw = await streamToArrayBuffer(message.raw);
    context.size = raw.byteLength;

    // The bytes actually POSTed: the message with the envelope recipient stamped
    // into the header block. Built once, so every retry resends it identically.
    const body = stampEnvelopeRecipient(raw, message.to);

    log("debug", { event: "relay_start", ...context });

    const headers = {
      Authorization: "Basic " + btoa(`actionmailbox:${env.INGRESS_PASSWORD}`),
      "Content-Type": "message/rfc822",
      "User-Agent": USER_AGENT,
      // Correlation only. The routing copy of the recipient rides inside the
      // message body; the relay ingress never sees these.
      // Sanitised because an unusual byte in an envelope address would make
      // fetch() throw before the request is even attempted, wedging the message
      // in a retry loop it can never escape.
      "X-Original-To": headerSafe(message.to),
      "X-Original-From": headerSafe(message.from),
    };

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const final = attempt === MAX_ATTEMPTS;
      let response;

      try {
        response = await fetch(ingressUrl, { method: "POST", headers, body });
      } catch (error) {
        // Network/fetch failure is transient. Never reject; let the message be
        // retried here and, failing that, by Cloudflare.
        log(final ? "error" : "info", {
          event: "relay_failed",
          outcome: final ? "exhausted_retries" : "will_retry",
          error: String(error),
          attempt,
          attempts: MAX_ATTEMPTS,
          ...context,
        });
        if (final) throw error;
        await sleep(BACKOFF_BASE_MS * attempt);
        continue;
      }

      if (response.ok) {
        log("info", {
          event: "relayed",
          outcome: "accepted",
          status: response.status,
          attempt,
          ...context,
        });
        return;
      }

      if (PERMANENT_STATUSES.has(response.status)) {
        // 401 = wrong ingress password, 415 = body wasn't message/rfc822.
        // Both are permanent for this message; bounce it so the failure is
        // visible instead of silently dropped.
        log("error", {
          event: "relay_rejected",
          outcome: "permanent_reject",
          status: response.status,
          reason:
            response.status === 401
              ? "INGRESS_PASSWORD does not match the Rails action_mailbox.ingress_password credential"
              : "Relay ingress rejected the content type; this is a Worker bug",
          attempt,
          ...context,
        });
        // The reason string is delivered to the sender in the SMTP failure, so
        // it stays generic; the diagnostic status lives in the log line above.
        message.setReject("Message could not be accepted for delivery");
        return;
      }

      // 404 (relay ingress not enabled in Rails), 429, and 5xx are all things a
      // retry can fix, so they must never bounce the sender.
      log(final ? "error" : "info", {
        event: "relay_failed",
        outcome: final ? "exhausted_retries" : "will_retry",
        status: response.status,
        attempt,
        attempts: MAX_ATTEMPTS,
        ...context,
      });
      if (final) {
        throw new Error(
          `Ingress unavailable after ${MAX_ATTEMPTS} attempts (HTTP ${response.status})`
        );
      }
      await sleep(BACKOFF_BASE_MS * attempt);
    }
  },
};

/**
 * Returns the message with `X-Original-To: <envelope recipient>` as its first
 * header, and any sender-supplied recipient header removed.
 *
 * Stripping is the security-relevant half. Rails routes on these headers, so a
 * sender-supplied copy naming another tenant's address would be a cross-tenant
 * injection: mail sent to any accepted local-part could be delivered into
 * someone else's inbox. Only the envelope recipient is trustworthy, because it
 * is the address the receiving MX actually accepted the message for.
 *
 * Everything from the blank line onwards is copied byte for byte; the body is
 * never parsed, decoded or re-encoded.
 */
function stampEnvelopeRecipient(raw, recipient) {
  // headerSafe also removes the CR/LF that would otherwise let an envelope
  // address inject headers of its own choosing into the message.
  const address = headerSafe(recipient);
  const bytes = new Uint8Array(raw);
  if (!address) return bytes;

  const end = headerBlockEnd(bytes);
  const block = LATIN1.decode(bytes.subarray(0, end));
  const stamped = `X-Original-To: ${address}\r\n` + stripUntrustedRecipients(block);

  return concatBytes(encodeLatin1(stamped), bytes.subarray(end));
}

/**
 * Byte offset of the blank line that ends the header block, i.e. the length of
 * the header block itself. A message with no blank line is all headers.
 */
function headerBlockEnd(bytes) {
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] !== 0x0a) continue;
    const next = bytes[i + 1];
    if (next === 0x0a) return i + 1;
    if (next === 0x0d && bytes[i + 2] === 0x0a) return i + 1;
  }
  return bytes.length;
}

/**
 * Drops every untrusted recipient header from a header block, including the
 * folded continuation lines that belong to it. Line terminators of the
 * surviving headers are preserved exactly as they arrived.
 */
function stripUntrustedRecipients(block) {
  const lines = block.match(/[^\n]*\n|[^\n]+/g) ?? [];
  let dropping = false;
  let kept = "";

  for (const line of lines) {
    // A leading space or tab means this line continues the previous header,
    // so it shares that header's fate.
    if (!/^[ \t]/.test(line)) dropping = UNTRUSTED_RECIPIENT_HEADER.test(line);
    if (!dropping) kept += line;
  }

  return kept;
}

const LATIN1 = new TextDecoder("latin1");

/**
 * latin1 maps bytes 0x00-0xFF to the code points of the same value, so it round
 * trips arbitrary bytes through a string unchanged. TextEncoder is UTF-8 only,
 * hence the manual loop.
 */
function encodeLatin1(text) {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i) & 0xff;
  return bytes;
}

function concatBytes(first, second) {
  const result = new Uint8Array(first.length + second.length);
  result.set(first);
  result.set(second, first.length);
  return result;
}

const LEVELS = { debug: 10, info: 20, error: 30 };

/**
 * Structured single-line JSON logger.
 *
 * One JSON object per line so Workers Logs can filter on fields (status,
 * outcome, message_id) instead of substring-matching prose. Honours LOG_LEVEL
 * ("debug" | "info" | "error"; default "info").
 */
function createLogger(env) {
  const configured = String(env.LOG_LEVEL ?? "info").toLowerCase();
  const threshold = LEVELS[configured] ?? LEVELS.info;

  return (level, fields) => {
    if (LEVELS[level] < threshold) return;
    const line = JSON.stringify({ level, worker: USER_AGENT, ...fields });
    if (level === "error") console.error(line);
    else console.log(line);
  };
}

/**
 * Envelope addresses are personal data, so they are logged only when
 * LOG_ADDRESSES is explicitly enabled. Otherwise correlate on message_id.
 *
 * Deliberately not hashed when disabled: the address space is small enough that
 * a hash is trivially reversible by dictionary, so it would imply a privacy
 * guarantee it does not provide.
 */
function addressFields(message, env) {
  if (!isEnabled(env.LOG_ADDRESSES)) return {};
  return { to: message.to || "", from: message.from || "" };
}

/** Accepts real booleans (wrangler.toml) and strings (dashboard vars). */
function isEnabled(value) {
  if (typeof value === "boolean") return value;
  return ["true", "1", "yes", "on"].includes(String(value ?? "").trim().toLowerCase());
}

/**
 * Strips anything outside printable US-ASCII so a value is always a legal HTTP
 * header. Guards against CR/LF header injection as well as fetch() throwing.
 */
function headerSafe(value) {
  return String(value ?? "").replace(/[^\x20-\x7E]/g, "");
}

/** Reads a header without assuming Email Workers exposes one. */
function safeHeader(message, name) {
  try {
    return message.headers?.get(name) || null;
  } catch {
    return null;
  }
}

/** Reads a ReadableStream fully into a single ArrayBuffer. */
async function streamToArrayBuffer(stream) {
  const reader = stream.getReader();
  const chunks = [];
  let size = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.length;
    }
  } finally {
    reader.releaseLock();
  }

  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result.buffer;
}

/** Promise-based delay. */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
