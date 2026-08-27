import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.js";

const RAW =
  "Message-ID: <abc123@sender.test>\r\n" +
  "From: sender@example.com\r\n" +
  "To: inbound@example.com\r\n" +
  "Subject: hello\r\n" +
  "\r\n" +
  "body\r\n";

/** What the ingress must receive: the raw message with the envelope stamped on. */
function stamped(raw = RAW, to = "inbound@example.com") {
  return `X-Original-To: ${to}\r\n` + raw;
}

const ENV = {
  INGRESS_URL: "https://app.example.com/rails/action_mailbox/relay/inbound_emails",
  INGRESS_PASSWORD: "s3cret",
};

/**
 * Minimal stand-in for Cloudflare's ForwardableEmailMessage. `raw` is delivered
 * in two chunks so the buffering path is exercised rather than assumed.
 */
function makeMessage(overrides = {}) {
  // `raw` is consumed here to build the stream, so it must not survive into the
  // spread below and overwrite that stream with a plain string.
  const { raw: source, ...rest } = overrides;
  const bytes = new TextEncoder().encode(source ?? RAW);
  return {
    to: "inbound@example.com",
    from: "sender@example.com",
    rawSize: bytes.length,
    headers: new Headers({ "message-id": "<abc123@sender.test>" }),
    raw: new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.slice(0, 10));
        controller.enqueue(bytes.slice(10));
        controller.close();
      },
    }),
    rejections: [],
    setReject(reason) {
      this.rejections.push(reason);
    },
    ...rest,
  };
}

/** Queues fetch outcomes; the last entry repeats once exhausted. */
function stubFetch(outcomes) {
  const calls = [];
  const fn = vi.fn(async (url, init) => {
    calls.push({ url, init });
    const outcome = outcomes[Math.min(calls.length - 1, outcomes.length - 1)];
    if (outcome === "neterr") throw new Error("ECONNREFUSED");
    return new Response(null, { status: outcome });
  });
  vi.stubGlobal("fetch", fn);
  return calls;
}

/** Runs the handler, capturing thrown errors and emitted log lines. */
async function relay({ outcomes = [204], env = {}, message } = {}) {
  const calls = stubFetch(outcomes);
  const msg = message ?? makeMessage();
  let error = null;
  try {
    await worker.email(msg, { ...ENV, ...env });
  } catch (err) {
    error = err;
  }
  return { calls, message: msg, error, logs: capturedLogs() };
}

let logSpy;
let errorSpy;

function capturedLogs() {
  return [...logSpy.mock.calls, ...errorSpy.mock.calls].map(([line]) => JSON.parse(line));
}

beforeEach(() => {
  // Backoff is real time; collapse it so the suite stays fast.
  vi.spyOn(globalThis, "setTimeout").mockImplementation((fn) => fn());
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("relay ingress contract", () => {
  it("POSTs the raw message as message/rfc822, body otherwise untouched", async () => {
    const { calls } = await relay();

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(ENV.INGRESS_URL);
    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].init.headers["Content-Type"]).toBe("message/rfc822");
    expect(new TextDecoder().decode(calls[0].init.body)).toBe(stamped());
  });

  it("authenticates as the literal user 'actionmailbox'", async () => {
    const { calls } = await relay();

    const expected = "Basic " + btoa("actionmailbox:s3cret");
    expect(calls[0].init.headers.Authorization).toBe(expected);
    expect(atob(expected.slice(6))).toBe("actionmailbox:s3cret");
  });

  it("sends correlation headers and a descriptive User-Agent", async () => {
    const { calls } = await relay();

    expect(calls[0].init.headers["User-Agent"]).toMatch(/^action-mailbox-cloudflare\//);
    expect(calls[0].init.headers["X-Original-To"]).toBe("inbound@example.com");
    expect(calls[0].init.headers["X-Original-From"]).toBe("sender@example.com");
  });
});

describe("permanent failures bounce the sender", () => {
  it.each([401, 415])("rejects on %i without retrying", async (status) => {
    const { calls, message, error } = await relay({ outcomes: [status] });

    expect(calls).toHaveLength(1);
    expect(message.rejections).toHaveLength(1);
    expect(error).toBeNull();
  });

  it("keeps the diagnostic status out of the sender-visible reason", async () => {
    const { message, logs } = await relay({ outcomes: [401] });

    expect(message.rejections[0]).not.toMatch(/401/);
    expect(logs.at(-1)).toMatchObject({ status: 401, outcome: "permanent_reject" });
  });
});

describe("transient failures retry and never bounce", () => {
  it.each([404, 429, 500, 502, 503, "neterr"])(
    "retries %s three times then throws",
    async (outcome) => {
      const { calls, message, error } = await relay({ outcomes: [outcome] });

      expect(calls).toHaveLength(3);
      expect(message.rejections).toHaveLength(0);
      expect(error).toBeInstanceOf(Error);
    }
  );

  it.each([503, "neterr"])("recovers when %s is followed by success", async (outcome) => {
    const { calls, message, error } = await relay({ outcomes: [outcome, 204] });

    expect(calls).toHaveLength(2);
    expect(message.rejections).toHaveLength(0);
    expect(error).toBeNull();
  });

  it("resends identical bytes on every attempt", async () => {
    const { calls } = await relay({ outcomes: [503, 503, 204] });

    const bodies = calls.map(({ init }) => new TextDecoder().decode(init.body));
    expect(bodies).toEqual([stamped(), stamped(), stamped()]);
  });
});

describe("success", () => {
  it.each([200, 204, 299])("treats %i as accepted", async (status) => {
    const { calls, message, error } = await relay({ outcomes: [status] });

    expect(calls).toHaveLength(1);
    expect(message.rejections).toHaveLength(0);
    expect(error).toBeNull();
  });
});

describe("misconfiguration queues mail instead of bouncing it", () => {
  it.each([
    ["INGRESS_URL", { INGRESS_URL: "" }],
    ["INGRESS_PASSWORD", { INGRESS_PASSWORD: "" }],
    ["both", { INGRESS_URL: "", INGRESS_PASSWORD: undefined }],
  ])("throws without contacting the ingress when %s is missing", async (_name, env) => {
    const { calls, message, error, logs } = await relay({ env });

    expect(calls).toHaveLength(0);
    expect(message.rejections).toHaveLength(0);
    expect(error).toBeInstanceOf(Error);
    expect(logs[0]).toMatchObject({ event: "config_error", level: "error" });
  });

  it("never sends an empty password that Rails would answer with 401", async () => {
    // Regression guard: an unset secret must not become `actionmailbox:` on the
    // wire, because the resulting 401 permanently bounces every message.
    const { calls } = await relay({ env: { INGRESS_PASSWORD: "" }, outcomes: [401] });

    expect(calls).toHaveLength(0);
  });
});

describe("header sanitisation", () => {
  it("strips characters that would make fetch throw", async () => {
    const message = makeMessage({ to: "victim@example.com\r\nX-Injected: yes" });
    const { calls, error } = await relay({ message });

    expect(error).toBeNull();
    expect(calls[0].init.headers["X-Original-To"]).toBe("victim@example.comX-Injected: yes");
    expect(calls[0].init.headers["X-Original-To"]).not.toMatch(/[\r\n]/);
  });

  it("produces headers the runtime actually accepts", async () => {
    const message = makeMessage({ to: "unicode\u2028\u0000@example.com" });
    const { calls } = await relay({ message });

    // Constructing Headers throws on an illegal value, so this asserts legality.
    expect(() => new Headers(calls[0].init.headers)).not.toThrow();
    expect(calls[0].init.headers["X-Original-To"]).toMatch(/^[\x20-\x7E]*$/);
  });

  it("would otherwise wedge the message in an inescapable retry loop", async () => {
    // Proves the sanitiser is load-bearing: the runtime rejects the raw value
    // outright, and that throw would escape email() on every redelivery.
    expect(() => new Headers({ "X-Original-To": "a@b.com\r\nX-Injected: yes" })).toThrow();
  });

  it("tolerates a message with no envelope addresses", async () => {
    const message = makeMessage({ to: undefined, from: null });
    const { calls, error } = await relay({ message });

    expect(error).toBeNull();
    expect(calls[0].init.headers["X-Original-To"]).toBe("");
  });
});

describe("envelope recipient stamping", () => {
  // The relay ingress reads only the request body, so an HTTP header cannot
  // tell Rails who the mail was actually addressed to. For a bcc'd or
  // list-expanded message the envelope recipient appears nowhere else, and
  // Rails silently discarded it. The recipient has to travel inside the message.
  it("stamps the envelope recipient as the first header of the raw message", async () => {
    const { calls } = await relay();

    const body = new TextDecoder().decode(calls[0].init.body);
    expect(body.startsWith("X-Original-To: inbound@example.com\r\n")).toBe(true);
  });

  it("leaves every other byte of the message alone", async () => {
    const raw = RAW.replace("body", "b\u00f8dy \u2014 \u00e9");
    const { calls } = await relay({ message: makeMessage({ raw }) });

    const body = new TextDecoder().decode(calls[0].init.body);
    expect(body).toBe(stamped(raw));
  });

  it("relays unchanged when there is no envelope recipient", async () => {
    const { calls, error } = await relay({ message: makeMessage({ to: undefined }) });

    expect(error).toBeNull();
    expect(new TextDecoder().decode(calls[0].init.body)).toBe(RAW);
  });

  it("resends the same stamped bytes on every retry", async () => {
    const { calls } = await relay({ outcomes: [503, 204] });

    const bodies = calls.map(({ init }) => new TextDecoder().decode(init.body));
    expect(bodies).toEqual([stamped(), stamped()]);
  });
});

describe("stamping cannot be forged by the sender", () => {
  // Rails routes on the recipient headers, so a sender-supplied copy would be a
  // cross-tenant injection: mail addressed to a junk local-part could name
  // another tenant's inbox and be delivered into it.
  it.each(["X-Original-To", "Delivered-To"])("strips a sender-supplied %s", async (name) => {
    const raw = `${name}: victim-abcdef123456@inbox.example.com\r\n` + RAW;
    const { calls } = await relay({ message: makeMessage({ raw }) });

    const body = new TextDecoder().decode(calls[0].init.body);
    expect(body).not.toMatch(/victim-abcdef123456/);
    expect(body).toBe(stamped());
  });

  it("matches the header name case-insensitively and tolerates odd spacing", async () => {
    const raw = "x-ORIGINAL-to :  victim-abcdef123456@inbox.example.com\r\n" + RAW;
    const { calls } = await relay({ message: makeMessage({ raw }) });

    expect(new TextDecoder().decode(calls[0].init.body)).toBe(stamped());
  });

  it("strips the folded continuation lines of a stripped header", async () => {
    const raw =
      "X-Original-To: victim-abcdef123456@inbox.example.com,\r\n" +
      "\tsecond-abcdef123456@inbox.example.com\r\n" +
      RAW;
    const { calls } = await relay({ message: makeMessage({ raw }) });

    const body = new TextDecoder().decode(calls[0].init.body);
    expect(body).not.toMatch(/second-abcdef123456/);
    expect(body).toBe(stamped());
  });

  it("strips every occurrence, not just the first", async () => {
    const raw =
      "X-Original-To: one-abcdef123456@inbox.example.com\r\n" +
      "Subject: interleaved\r\n" +
      "X-Original-To: two-abcdef123456@inbox.example.com\r\n" +
      RAW;
    const { calls } = await relay({ message: makeMessage({ raw }) });

    const body = new TextDecoder().decode(calls[0].init.body);
    expect(body).not.toMatch(/abcdef123456/);
    expect(body).toBe(stamped("Subject: interleaved\r\n" + RAW));
  });

  it("never touches the message body, only the header block", async () => {
    const raw = RAW + "X-Original-To: quoted-in-body@example.com\r\n";
    const { calls } = await relay({ message: makeMessage({ raw }) });

    const body = new TextDecoder().decode(calls[0].init.body);
    expect(body).toMatch(/quoted-in-body@example.com/);
    expect(body).toBe(stamped(raw));
  });

  it("cannot be used to inject additional headers via the envelope address", async () => {
    const message = makeMessage({ to: "a@b.com\r\nX-Injected: yes\r\n" });
    const { calls } = await relay({ message });

    // The address is flattened into the one header rather than splitting into
    // two: there is no line of its own for the injected name to start.
    const lines = new TextDecoder().decode(calls[0].init.body).split("\r\n");
    expect(lines[0]).toBe("X-Original-To: a@b.comX-Injected: yes");
    expect(lines.some((line) => line.startsWith("X-Injected"))).toBe(false);
  });

  it("handles a bare-LF header block", async () => {
    const raw = RAW.replaceAll("\r\n", "\n");
    const injected = "X-Original-To: victim-abcdef123456@inbox.example.com\n" + raw;
    const { calls } = await relay({ message: makeMessage({ raw: injected }) });

    const body = new TextDecoder().decode(calls[0].init.body);
    expect(body).not.toMatch(/victim-abcdef123456/);
    expect(body).toBe(stamped(raw));
  });
});

describe("logging", () => {
  it("emits parseable single-line JSON", async () => {
    await relay({ outcomes: [503, 204] });

    // capturedLogs() already JSON.parses, so reaching here proves validity.
    const logs = capturedLogs();
    expect(logs).toHaveLength(2);
    for (const line of logs) {
      expect(line).toHaveProperty("level");
      expect(line).toHaveProperty("event");
    }
  });

  it("carries the Message-ID as the Rails correlation key", async () => {
    const { logs } = await relay();

    expect(logs[0].message_id).toBe("<abc123@sender.test>");
  });

  it("works when Email Workers exposes no headers", async () => {
    const { error, logs } = await relay({ message: makeMessage({ headers: undefined }) });

    expect(error).toBeNull();
    expect(logs[0].message_id).toBeNull();
  });

  it("logs recoverable retries below error level", async () => {
    const { logs } = await relay({ outcomes: [503, 204] });

    expect(logs.map((l) => l.level)).toEqual(["info", "info"]);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("escalates to error only once retries are exhausted", async () => {
    const { logs } = await relay({ outcomes: [503] });

    expect(logs.map((l) => l.outcome)).toEqual([
      "will_retry",
      "will_retry",
      "exhausted_retries",
    ]);
    expect(logs.at(-1).level).toBe("error");
  });

  describe("LOG_LEVEL", () => {
    it("omits receipt lines at the default level", async () => {
      const { logs } = await relay();

      expect(logs.map((l) => l.event)).toEqual(["relayed"]);
    });

    it("adds receipt lines at debug", async () => {
      const { logs } = await relay({ env: { LOG_LEVEL: "debug" } });

      expect(logs.map((l) => l.event)).toEqual(["relay_start", "relayed"]);
    });

    it("suppresses successful deliveries at error", async () => {
      const { logs } = await relay({ env: { LOG_LEVEL: "error" } });

      expect(logs).toHaveLength(0);
    });

    it("still reports permanent failures at error", async () => {
      const { logs } = await relay({ outcomes: [401], env: { LOG_LEVEL: "error" } });

      expect(logs).toHaveLength(1);
    });

    it("falls back to info for an unrecognised value", async () => {
      const { logs } = await relay({ env: { LOG_LEVEL: "banana" } });

      expect(logs.map((l) => l.event)).toEqual(["relayed"]);
    });
  });

  describe("LOG_ADDRESSES", () => {
    it("omits envelope addresses by default", async () => {
      const { logs } = await relay();

      expect(logs[0].to).toBeUndefined();
      expect(logs[0].from).toBeUndefined();
    });

    it("never leaks an address into any line when disabled", async () => {
      const { logs } = await relay({ outcomes: [503] });

      expect(JSON.stringify(logs)).not.toContain("example.com");
    });

    it.each(["true", "1", "yes", "on", true])("includes them when set to %s", async (value) => {
      const { logs } = await relay({ env: { LOG_ADDRESSES: value } });

      expect(logs[0]).toMatchObject({
        to: "inbound@example.com",
        from: "sender@example.com",
      });
    });

    it.each(["false", "0", "no", "", false, undefined])(
      "keeps them out when set to %s",
      async (value) => {
        const { logs } = await relay({ env: { LOG_ADDRESSES: value } });

        expect(logs[0].to).toBeUndefined();
      }
    );
  });
});
