<img src="assets/logo.svg" alt="" width="76">

# action-mailbox-cloudflare

A Cloudflare Email Worker that relays inbound email to a Rails application's Action Mailbox **relay** ingress.

```
Internet → Cloudflare MX → Email Worker → HTTPS POST → Rails relay ingress
```

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/AttuneSolutions/action-mailbox-cloudflare)

Cloudflare receives the mail on its own MX servers — its IP reputation, spam filtering, TLS and DDoS protection — and this Worker forwards the raw message to your app over HTTPS. No Postfix, no PTR management. The Worker is deliberately dumb: receive, relay raw, report success or failure. Its only edit is stamping the envelope recipient into an `X-Original-To` header (see [Envelope recipient](#envelope-recipient)); routing and business logic stay in your Rails mailbox classes.

---

## ⚠️ Required post-deploy steps

The deploy button does not do these. Until they're done the Worker can't deliver — but it fails safe: with either setting missing, mail is **retried, not bounced**.

1. Set the secret. It must match your Rails `action_mailbox.ingress_password` *exactly*:

   ```sh
   npx wrangler secret put INGRESS_PASSWORD
   ```

2. Set `INGRESS_URL` to your app's relay ingress — an editable field on the deploy button, otherwise `wrangler.toml` or Workers → Settings → Variables:

   ```
   https://app.example.com/rails/action_mailbox/relay/inbound_emails
   ```

3. In the Cloudflare dashboard: enable Email Routing on the domain, add the MX and TXT records it shows you, then add a routing rule — Routing rules → your address → **Send to a Worker** → this Worker.

---

## Rails setup

```ruby
# config/environments/production.rb
config.action_mailbox.ingress = :relay
```

Generate a password and store it with `bin/rails credentials:edit`:

```sh
openssl rand -hex 32
```

```yaml
action_mailbox:
  ingress_password: <the generated value>
```

This is the same value you pass to `wrangler secret put INGRESS_PASSWORD`. If you don't use encrypted credentials — Heroku, Fly, Kubernetes — Action Mailbox also reads `RAILS_INBOUND_EMAIL_PASSWORD`.

Action Mailbox requires Active Storage and Active Job: the ingress stores the raw message and processes it in a job.

```sh
bin/rails action_mailbox:install
bin/rails db:migrate
```

## Local development

Requires Node 22 or newer (a Wrangler 4 requirement).

```sh
npm install
cp .dev.vars.example .dev.vars   # then edit
npm run dev       # wrangler dev
npm test          # or npm run test:watch
npm run check     # build and validate config without deploying
npm run deploy
```

`.dev.vars.example` carries only `INGRESS_PASSWORD` — the deploy button turns every key in it into a prompted secret, and a secret shadows a var of the same name, so non-secret settings stay in `wrangler.toml` under `[vars]`. `wrangler dev` reads those vars directly; override one locally by adding it to your `.dev.vars`, which is gitignored and never read by the deploy button. Real deployments use `wrangler secret put`. To exercise the full path, point `INGRESS_URL` at a staging app, or use the Rails conductor at `/rails/conductor/action_mailbox/inbound_emails`. Once the routing rule is live, [`swaks`](https://www.jetmore.org/john/code/swaks/) drives a real message end to end:

```sh
swaks --to inbound@example.com --server <your-mx> --data - < message.eml
```

## How it handles failures

`setReject` sends a **permanent** SMTP failure, bouncing the sender, so it's used only where a retry cannot help. Everything else retries (3 attempts, 200ms then 400ms) and then throws, so Cloudflare redelivers later.

| Ingress response | Meaning | Behaviour |
| --- | --- | --- |
| `2xx` | Accepted | Done. |
| `401` | `INGRESS_PASSWORD` doesn't match the Rails credential | **Permanent.** Bounce, logged as an error. |
| `415` | Body wasn't `message/rfc822` | **Permanent.** Bounce. Shouldn't happen — treat as a bug report. |
| `404` | Relay ingress not enabled in Rails | Retry, then throw. **No bounce.** |
| `429` | Rate limited | Retry, then throw. **No bounce.** |
| `5xx` | App error, or a deploy in progress | Retry, then throw. **No bounce.** |
| Network error | App unreachable | Retry, then throw. **No bounce.** |
| *(not sent)* | `INGRESS_URL` or `INGRESS_PASSWORD` unset | Throws before contacting the ingress. **No bounce.** |

The bounce text sent to senders is deliberately generic (`Message could not be accepted for delivery`); the status stays in your logs.

## Logging

Workers Logs is enabled in `wrangler.toml`, so logs are queryable under your Worker → **Logs** and expire on their own with no cleanup to manage:

| Plan | Retention | Included |
| --- | --- | --- |
| Free | 3 days | 200,000 logs/day |
| Paid | 7 days | 20M logs/month, then $0.60/million |

Retention is fixed by plan, not configurable. Email volumes stay comfortably free — 10,000 messages/month is roughly 10,000 lines against a *daily* allowance of 200,000. `head_sampling_rate` stays at `1`: sampling suits busy HTTP Workers, but here the one line you'd drop is the one explaining a bounce.

Logs are single-line JSON, so you can filter on fields rather than substring-match prose:

```json
{"level":"info","worker":"action-mailbox-cloudflare/1.0.0","event":"relay_failed",
 "outcome":"will_retry","status":503,"attempt":1,"attempts":3,
 "message_id":"<abc123@sender.test>","size":10241}
```

`event` is one of `relay_start`, `relayed`, `relay_failed`, `relay_rejected`, `config_error`; `outcome` is one of `accepted`, `will_retry`, `exhausted_retries`, `permanent_reject`. Recoverable retries log at `info` and only exhausted ones reach `error`, so error level stays useful for alerting.

**`message_id` is the join key.** Rails records the same value on `ActionMailbox::InboundEmail#message_id`, so one identifier ties a Worker log to a record in your app.

| Var | Default | Effect |
| --- | --- | --- |
| `LOG_LEVEL` | `info` | `debug` adds a line per message received; `info` logs deliveries, retries and failures; `error` logs failures only. |
| `LOG_ADDRESSES` | `false` | Include envelope `to`/`from` in logs. |

Envelope addresses are personal data, so they're off by default and logs carry only the Message-ID. Bodies are never logged. For live debugging, `npx wrangler tail` streams logs with no retention and no cost.

**Beyond 7 days:** ship the `workers_trace_events` dataset to a destination you own with [Workers Logpush](https://developers.cloudflare.com/workers/observability/logs/logpush/) and set the lifecycle policy there. Not enabled here: it needs the Workers Paid plan, and `logpush = true` alone isn't sufficient — the Logpush job is account-level and must be created against your own destination.

## Envelope recipient

The relay ingress reads only the request body, so an HTTP header cannot tell Rails which address the mail was accepted for. A bcc'd, alias-expanded or list-expanded message carries that address nowhere in the message either — `To` and `Cc` name somebody else entirely. Without it, Rails cannot route the message and will silently discard it.

So the Worker stamps it into the message itself, as the first header:

```
X-Original-To: inbox-token@inbox.example.com
```

Route on that header in `ApplicationMailbox`:

```ruby
routing ->(inbound_email) {
  Inbox.exists?(address: inbound_email.mail["X-Original-To"]&.value)
} => :inbox
```

Two properties matter for security:

- **Any sender-supplied `X-Original-To` or `Delivered-To` is stripped first**, including folded continuation lines. Both are trivially forgeable by the sender, and an app that routes on them would otherwise deliver mail into an inbox the sender merely named — across tenant boundaries, in a multi-tenant app.
- **The stamped value is the envelope recipient**, the address the receiving MX actually accepted the message for, sanitised to printable US-ASCII so it cannot inject headers of its own.

Everything from the blank line onwards is copied byte for byte; the body is never parsed or re-encoded.

## Non-goals

- No message parsing — the message is relayed as received, apart from the `X-Original-To` stamp, and re-parsed by Rails.
- No fan-out and no multi-destination routing table. Route in your mailbox classes, where the business logic lives.

Zero runtime dependencies; `wrangler` and `vitest` are devDependencies only.

## License

MIT © Attune Solutions Ltd — see [LICENSE](LICENSE).
