# Product usage data and diagnostics

T3 Code sends lightweight product usage events and relay connection traces to keep the app reliable and fast. Prompts, responses, file contents, and credentials are never included (unless you explicitly approve an [agent feedback](#agent-feedback) card with conversation text attached).

## Product usage events

The server sends usage events to `ingest.t3.codes` under a hashed random install ID (plus a hashed T3 Connect account ID when signed in, and random client device IDs). Events contain provider, catalog model name (non-catalog models report as custom), reasoning effort, permission mode, turn/request outcome, duration, release channel, and token counts.

## Disable telemetry

- **Server / CLI**: Set `T3CODE_TELEMETRY_ENABLED=false` or `DO_NOT_TRACK=1` before starting (`DO_NOT_TRACK=1` takes precedence). CI environments (`CI`, `GITHUB_ACTIONS`, `GITLAB_CI`, `JENKINS_URL`) disable telemetry by default unless `T3CODE_TELEMETRY_ENABLED=true`.
- **Desktop app**: Export `T3CODE_TELEMETRY_ENABLED=false` or `DO_NOT_TRACK=1` in your shell profile (macOS/Linux) or user environment variables (Windows) and restart.
- **Managed policy**: Administrators can set `"telemetry": false` in [managed policy](./managed-policy.md#other-capabilities) for servers and desktop apps.
- **Mobile app**: Toggle **Send crash reports** and **Send connection traces** separately in **Settings → About T3 Code → Diagnostics**.

## Relay connection diagnostics

T3 Connect sends connection timings, request paths, environment/thread IDs, and error types (no addresses, logs, or stack frames) to Axiom. Disabled by the server telemetry opt-outs above or by `T3CODE_OTEL_SDK_DISABLED` / `OTEL_SDK_DISABLED`.

## Agent feedback

Optional tool for agents to report T3 Code bugs or missing capabilities. Configure in **Settings → Labs → Agent feedback**:

- **Off** (default): Feedback tools and `t3 feedback` are disabled.
- **When I ask**: Agents submit a report only when you ask, shown as an interactive approval card before anything leaves your machine.
- **Automatic**: Also sends minimal automated reports (problem kind + tool/command name only—no text or conversation) when an agent hits a T3 tool failure; enables `t3 feedback` CLI reporting (up to 10/hour).

Approval cards show exact payloads (expected/actual/workaround, turn outline with no text, and optional **Include the conversation** up to 16 KB). File paths, usernames, hostnames, git remotes, and secret-like strings are scrubbed before saving, and reports use one-off random IDs. Inspect local reports with `t3 feedback list [--json]`.

## Agent activity for mobile notifications

**Settings → Sharing & access → Publish agent activity** sends project/thread titles, model names, and turn status to the T3 Connect relay for [mobile notifications and live activities](./mobile-notifications.md). This is independent of telemetry—turn it off directly on the host if you don't want it.

## Export diagnostics to your own OpenTelemetry receiver

Open **Settings → Maintenance → Diagnostics** (per environment) and enter OTLP HTTP endpoints (e.g. `http://localhost:4318/v1/traces`), save, and restart the server. Use **Test** to verify connectivity.

`T3CODE_OTLP_*_URL` and standard `OTEL_EXPORTER_OTLP_*` env vars override saved settings (use `T3CODE_OTLP_HEADERS` / `T3CODE_OTLP_PROTOCOL=http/protobuf` or the standard `OTEL_EXPORTER_OTLP_*` equivalents for auth and protobuf). Saved endpoints are sent without headers (neither `T3CODE_OTLP_HEADERS` nor `OTEL_EXPORTER_OTLP_*HEADERS`). For a collector that needs auth headers, set its endpoint with `T3CODE_OTLP_*_URL` plus `T3CODE_OTLP_HEADERS`, or with `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_<SIGNAL>_ENDPOINT` plus the matching `OTEL_EXPORTER_OTLP_[<SIGNAL>_]HEADERS`.

## Report errors to your own Sentry or GlitchTip

A server can report unexpected failures to a Sentry-protocol intake you run (Sentry, GlitchTip). It is off unless you set a DSN before starting the server:

- `T3CODE_ERROR_REPORTING_DSN`: where the server reports its own failures.
- `T3CODE_ERROR_REPORTING_CLIENT_DSN`: handed to the web, desktop and mobile apps connected to this server, which report to it directly. Use an address they can reach from wherever they run. Defaults to the server's DSN.
- `T3CODE_ERROR_REPORTING_MIN_LEVEL`: the lowest server log level reported (`Error` by default; `Warn` also reports retried and recovered failures).
- `T3CODE_ERROR_REPORTING_SAMPLE_RATE`: the share of errors sent, from 0 to 1 (default 1).
- `T3CODE_ERROR_REPORTING_ENVIRONMENT`: the environment reports are filed under (default `production`). Development and CI servers report only when it is set.

Processes the server starts for agents do not inherit these variables, so a development server an agent runs does not report into your project.

The server reports defects and errors it logs, failed provider sessions, deliveries that did not go out, failed updates, and a linked environment unreachable for more than five minutes. Apps report unhandled errors, requests that fail unexpectedly, voice recordings that fail to finish or transcribe, failures in background listeners, device streams, and the offline message outbox, and an environment that keeps reconnecting for more than five minutes. Each problem is sent once a day with a count of its repeats, and at most 10 reports a minute leave each server or app.

Reports carry the error type, stack frames relative to T3 Code's own files, the app version and surface, the server's host name, and an excerpt of the error message of at most 300 characters. The excerpt has URL query values, paths, emails, and secret-shaped strings removed, but it can still hold fragments of what failed, such as a command or a provider's answer. Apps report an environment's failures only to the intake that environment hands out, and their own errors only to the intake of the server that serves them. Only sessions that may read diagnostics receive an intake address.
