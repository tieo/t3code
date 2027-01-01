# Privacy and telemetry

In **Settings → General → Privacy & telemetry** on web or desktop choose a level. Usage events exclude prompts, replies, file contents and repository names. See the [privacy policy](https://t3.codes/privacy-policy) for collection and retention details.

- **Minimal** (default) sends individual events with device and app details, provider, catalog model, permissions, tool names, outcomes, timings and token counts. Vendor lists can include early-access models. Custom names become labels. Connection diagnostics are on.
- **Full** adds filtered custom model names, sign-in type, enabled providers, changed setting names, tool counts, performance and automatic error reports. **Assume a custom name can identify your company or deployment.**
- **Off** stops usage events, automatic error reports, connection diagnostics and agent feedback delivery. Queued events are dropped. In-flight requests can finish. Provider requests, update checks, mobile reports, local logs and your own exports have separate controls.

## Check other devices

Settings lists computers that differ from this device. Changes apply to connected, writable, unlocked hosts. Check which hosts accepted the change. Applying Full can immediately raise connected hosts on Minimal. Raising a host from Off needs confirmation. Reconnecting can lower a host's level if your choice is newer, never raise it.

Check offline or read-only hosts directly. Hosts that predate the three levels ignore your saved choice. To opt out, set `T3CODE_TELEMETRY_ENABLED=false` on those hosts.

## Environment variables and managed policies

Set `T3CODE_TELEMETRY_ENABLED=false` before starting a server. For a service put it in [`service.env`](./background-service.md#configure-the-service-environment) and run `t3 service restart`. For desktop set it in your login shell or PowerShell profile and restart. For WSL set it in Windows user environment variables. Check that Settings shows a locked level.

Precedence, highest first:

1. [Managed policy](./managed-policy.md#other-capabilities) disabling telemetry
2. `DO_NOT_TRACK=1`
3. `T3CODE_TELEMETRY_ENABLED=false`
4. `T3CODE_TELEMETRY_TIER` (`off`, `minimal` or `full`, invalid values mean Off)
5. `T3CODE_TELEMETRY_ENABLED=true` (can override saved Off)
6. CI detection (Off), then saved choice

## Separate diagnostics

- On mobile disable **Send crash reports** and **Send connection traces** in **Settings → About T3 Code → Diagnostics**. Host settings don't control these. Crash reports can include messages, stack traces and IDs. Review local reports before sharing.
- At Minimal and Full, Connect traces include timings, request paths, thread and environment IDs, session ID, version and error types. The relay sends traces and mobile reports to Axiom, with about 30 days' retention.
- **Settings → Sharing & access → Publish agent activity** shares project and thread titles, models and status with the relay for [phone alerts](./remote-access.md#mobile-notifications). Turn it off separately on each host.

## Your data

Hashed IDs link installations, devices and Connect accounts over time. Turning telemetry off leaves previous data in place. Current usage events go to `ingest.t3.codes/v2/events` and can reach PostHog. Older builds also stored IP and location details. Usage events expire after five years plus cleanup time. Account and device links have no fixed expiry.

Email [privacy@t3.tools](mailto:privacy@t3.tools) to ask for a copy of your data or to delete it. Include:

- the contents of the `anonymous-id` file from each computer that runs T3 Code,
- your T3 Connect account email, if you signed in.

We use these IDs to find your usage events. Mobile crash reports, connection traces and agent feedback reports do not carry these IDs, so we may not be able to find those reports.

## Agent feedback

In **Settings → Maintenance → Agent feedback**, choose **Off**, **When I ask** (default) or **Automatic**. Review redactions before approving. **Include the conversation** adds up to 16 KB of text. Automatic reports omit conversation and free-form text but can include tool names, error codes, provider and model. Reports stay local when telemetry is Off. Inspect them with `t3 feedback list`.

## Export diagnostics to your own OpenTelemetry receiver

This sends traces, metrics, and logs to a receiver that you run. It is separate from T3 Code telemetry, and Off does not stop it.

Open **Settings → Maintenance → Diagnostics** (per environment), enter OTLP HTTP endpoints (for example `http://localhost:4318/v1/traces`), save, and restart the server. Use **Test** to check the connection.

`T3CODE_OTLP_*_URL` and the standard `OTEL_EXPORTER_OTLP_*` variables override saved settings. For auth and protobuf, use `T3CODE_OTLP_HEADERS` / `T3CODE_OTLP_PROTOCOL=http/protobuf` or the standard `OTEL_EXPORTER_OTLP_*` equivalents.

Saved endpoints are sent without headers. For a receiver that needs auth headers, set its endpoint with `T3CODE_OTLP_*_URL` plus `T3CODE_OTLP_HEADERS`, or with `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_<SIGNAL>_ENDPOINT` plus the matching `OTEL_EXPORTER_OTLP_[<SIGNAL>_]HEADERS`.

## Report errors to your own Sentry or GlitchTip

A server can report unexpected failures to a Sentry-protocol intake you run (Sentry, GlitchTip). It is off unless you set a DSN before starting the server:

- `T3CODE_ERROR_REPORTING_DSN`: where the server reports its own failures.
- `T3CODE_ERROR_REPORTING_CLIENT_DSN`: handed to the web, desktop and mobile apps connected to this server, which report to it directly. Use an address they can reach from wherever they run. Defaults to the server's DSN.
- `T3CODE_ERROR_REPORTING_MIN_LEVEL`: the lowest server log level reported (`Error` by default; `Warn` also reports retried and recovered failures).
- `T3CODE_ERROR_REPORTING_SAMPLE_RATE`: the share of errors sent, from 0 to 1 (default 1).
- `T3CODE_ERROR_REPORTING_ENVIRONMENT`: the environment reports are filed under (default `production`). Development and CI servers report only when it is set.

Processes the server starts for agents do not inherit these variables, so a development server an agent runs does not report into your project.

The server reports defects and errors it logs, failed provider sessions, deliveries that did not go out, failed updates, and a linked environment unreachable for more than five minutes. Apps report unhandled errors, requests that fail unexpectedly, failed attachment uploads, voice recordings that fail to finish or transcribe, failures in background listeners, device streams, and the offline message outbox, and an environment that keeps reconnecting for more than five minutes. Each problem is sent once a day with a count of its repeats, and at most 10 reports a minute leave each server or app.

Reports carry the error type, stack frames relative to T3 Code's own files, the app version and surface, the server's host name, and an excerpt of the error message of at most 300 characters. The excerpt has URL query values, paths, emails, and secret-shaped strings removed, but it can still hold fragments of what failed, such as a command or a provider's answer. Apps report an environment's failures only to the intake that environment hands out, and their own errors only to the intake of the server that serves them. Only sessions that may read diagnostics receive an intake address.
