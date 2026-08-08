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
 */

const VERSION = "1.0.0";
const USER_AGENT = `action-mailbox-cloudflare/${VERSION}`;

const MAX_ATTEMPTS = 3;
const BACKOFF_BASE_MS = 200;

/** Statuses the relay ingress uses to signal a permanently undeliverable message. */
const PERMANENT_STATUSES = new Set([401, 415]);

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

    log("debug", { event: "relay_start", ...context });

    const headers = {
      Authorization: "Basic " + btoa(`actionmailbox:${env.INGRESS_PASSWORD}`),
      "Content-Type": "message/rfc822",
      "User-Agent": USER_AGENT,
      // Correlation only — Rails re-parses the raw message for the real values.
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
        response = await fetch(ingressUrl, { method: "POST", headers, body: raw });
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
