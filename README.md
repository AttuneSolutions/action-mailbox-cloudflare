# action-mailbox-cloudflare

A Cloudflare Email Worker that relays inbound email to a Rails application's Action Mailbox **relay** ingress.

```
Internet → Cloudflare MX → Email Worker → HTTPS POST → Rails relay ingress
```

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/AttuneSolutions/action-mailbox-cloudflare)

Cloudflare Email Routing receives the mail on its own MX servers — its IP reputation, its spam filtering, its TLS and DDoS protection — then this Worker forwards the raw message to your app over HTTPS. It replaces self-hosted inbound mail infrastructure (Postfix, spam filtering, PTR management).

The Worker is deliberately dumb: receive, relay raw, report success or failure. It does not parse the message. All routing and business logic lives in your Rails mailbox classes.

---

## ⚠️ Required post-deploy steps

**The deploy button does not do these.** Until they're done the Worker cannot deliver — but it fails safe: with `INGRESS_URL` or `INGRESS_PASSWORD` unset, mail is **retried by Cloudflare, not bounced**, so nothing is lost while you finish configuring.

1. **Set the ingress password secret.** It must match your Rails `action_mailbox.ingress_password` credential *exactly*:

   ```sh
   npx wrangler secret put INGRESS_PASSWORD
   ```

2. **Set the `INGRESS_URL` var** to your app's relay ingress URL (the deploy button offers this as an editable field; otherwise set it in `wrangler.toml` or under Workers → Settings → Variables):

   ```
   https://app.example.com/rails/action_mailbox/relay/inbound_emails
   ```

3. **Wire up Email Routing in the Cloudflare dashboard:**
   - Enable Email Routing on the domain.
   - Add the MX and TXT records Cloudflare shows you (it can do this automatically if the domain uses Cloudflare DNS).
   - Create a routing rule: Email Routing → Routing rules → the address you want → **Send to a Worker** → this Worker.

---

## Rails setup

1. Use the relay ingress in the relevant environment config (e.g. `config/environments/production.rb`):

   ```ruby
   config.action_mailbox.ingress = :relay
   ```

2. Generate and store the ingress password:

   ```sh
   openssl rand -hex 32
   bin/rails credentials:edit
   ```

   ```yaml
   action_mailbox:
     ingress_password: <the generated value>
   ```

   This is the same value you pass to `wrangler secret put INGRESS_PASSWORD`.

   If you don't use encrypted credentials — Heroku, Fly, Kubernetes and similar — Action Mailbox also reads the password from the `RAILS_INBOUND_EMAIL_PASSWORD` environment variable instead.

3. Action Mailbox requires **Active Storage** and **Active Job** to be configured — the ingress stores the original raw message via Active Storage and processes it in a job. If you haven't already:

   ```sh
   bin/rails action_mailbox:install
   bin/rails db:migrate
   ```

## Local development

```sh
npm install
cp .dev.vars.example .dev.vars   # then edit
npm run dev
```

`.dev.vars` is gitignored and is for local development only. Real deployments set `INGRESS_PASSWORD` with `wrangler secret put` and `INGRESS_URL` as a var — never commit either.

To exercise the full path, point `INGRESS_URL` at a staging app, or use the Rails conductor at `/rails/conductor/action_mailbox/inbound_emails` in development to confirm messages are processed once they land. Once the Cloudflare routing rule is live, [`swaks`](https://www.jetmore.org/john/code/swaks/) can drive a real message through the whole inbound path:

```sh
swaks --to inbound@example.com --server <your-mx> --data - < message.eml
```

Run the test suite — it covers the ingress contract, every reject-vs-retry branch, and the logging behaviour:

```sh
npm test          # or: npm run test:watch
npm run check     # build + validate wrangler.toml without deploying
```

Deploy:

```sh
npm run deploy
```

## How it handles failures

`setReject` sends a **permanent** SMTP failure — the sender gets a bounce. It is used only for conditions a retry cannot fix. Anything transient is retried (3 attempts, 200ms then 400ms backoff) and then thrown, so Cloudflare retries delivery later and the message is not lost.

| Ingress response | Meaning | Worker behaviour |
| --- | --- | --- |
| `204` / any `2xx` | Accepted | Return. Done. |
| `401` | Bad credentials — `INGRESS_PASSWORD` doesn't match the Rails credential | **Permanent.** `setReject` → sender bounces. Logged as an error. |
| `415` | Body wasn't `message/rfc822` | **Permanent.** `setReject`. Should never happen; treat as a bug report. |
| `404` | Relay ingress not enabled in Rails | Transient. Retry, then throw. **No bounce.** |
| `429` | Rate limited | Transient. Retry, then throw. **No bounce.** |
| `5xx` | App error / deploy in progress | Transient. Retry, then throw. **No bounce.** |
| Network / fetch error | App unreachable | Transient. Retry, then throw. **No bounce.** |
| *(not sent)* | `INGRESS_URL` or `INGRESS_PASSWORD` unset | Transient. Throws before contacting the ingress. **No bounce.** |

The bounce message sent to the sender is deliberately generic (`Message could not be accepted for delivery`) — the HTTP status stays in your logs rather than being disclosed to whoever sent the mail.

## Logging and observability

Workers Logs is enabled in `wrangler.toml`, so logs are queryable in the dashboard (your Worker → **Logs**) with **no cleanup to manage** — Cloudflare expires them on its own:

| Plan | Retention | Included volume |
| --- | --- | --- |
| Free | 3 days | 200,000 logs/day |
| Paid | 7 days | 20M logs/month, then $0.60/million |

Retention is fixed by plan — it is not configurable. At email volumes this stays comfortably free: 10,000 messages/month emits roughly 10,000 log lines against a *daily* free allowance of 200,000. `head_sampling_rate` is deliberately left at `1`; sampling suits high-traffic HTTP Workers, but here the one line you'd drop is the one explaining a bounce.

Logs are single-line JSON so you can filter on fields rather than substring-match prose:

```json
{"level":"info","worker":"action-mailbox-cloudflare/1.0.0","event":"relay_failed",
 "outcome":"will_retry","status":503,"attempt":1,"attempts":3,
 "message_id":"<abc123@sender.test>","size":10241}
```

`event` is one of `relay_start`, `relayed`, `relay_failed`, `relay_rejected`, `config_error`; `outcome` is one of `accepted`, `will_retry`, `exhausted_retries`, `permanent_reject`.

**`message_id` is the join key.** Rails stores the same value on `ActionMailbox::InboundEmail#message_id`, so one identifier ties a Worker log to a record in your app — which is what turns "the mail never arrived" into a query instead of guesswork.

### Logging vars

| Var | Default | Effect |
| --- | --- | --- |
| `LOG_LEVEL` | `info` | `debug` adds a line per message received; `info` logs deliveries, retries and failures; `error` logs failures only. |
| `LOG_ADDRESSES` | `false` | Include envelope `to`/`from` in logs. |

Envelope addresses are personal data, so they are **off by default** — logs carry only the Message-ID. Bounded retention (3–7 days, enforced by Cloudflare) plus addresses-off is a sensible default for privacy-sensitive deployments; turn `LOG_ADDRESSES` on when you need to trace a specific sender. Message bodies are never logged.

For live debugging, `npx wrangler tail` streams logs with no retention and no cost.

### Retention beyond 7 days

If you need longer retention for compliance, use [Workers Logpush](https://developers.cloudflare.com/workers/observability/logs/logpush/) to ship the `workers_trace_events` dataset to a destination you own (R2, S3, Datadog, …), where you set the lifecycle policy. This is **not** enabled here, on purpose:

- It requires the Workers Paid plan, which would break the free deploy-button path.
- `logpush = true` in config is necessary but not sufficient — the Logpush *job* is account-level and must be created via the dashboard or API against your own destination.

To adopt it: add `logpush = true` to `wrangler.toml`, create an R2 bucket with a lifecycle rule for your retention window, then create a Logpush job pointing at it.

## What this Worker does not do

- No message parsing (no PostalMime) — the raw message is relayed verbatim and re-parsed by Rails.
- No fan-out to other systems, and no multi-destination routing table. Route in your Rails mailbox classes, where the business logic lives.

Zero runtime dependencies; `wrangler` is the only devDependency.

## License

MIT © Attune Solutions Ltd — see [LICENSE](LICENSE).
