# Changelog

All notable changes to this Marketplace plugin are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Version fields that must stay equal: root `package.json`, `plugin.json`, and
`servers/harvest-rest/package.json`. Default Harvest User-Agent is
`m2avc-harvest-mcp/<semver> (mn@m2avc.com)` from the root `package.json` semver.

Do not put tokens, Account IDs, person names, or exact live rates in this file.

## [0.6.0] - 2026-12-16

User retrieve/update on `harvest-rest`. Official remote MCP is unchanged
(`list_users` only; no retrieve-by-id or PATCH). Do **not** treat this version
bump as a Marketplace publish.

### harvest-rest tools

- `get_user` (`GET /v2/users/{USER_ID}`) so callers can confirm before/after
- `update_user` (`PATCH /v2/users/{USER_ID}`)
  - Required `user_id`; at least one updatable field
  - Optional, sent only when supplied: `first_name`, `last_name`, `email`,
    `telephone`, `timezone`, `has_access_to_all_future_projects`,
    `is_contractor`, `is_active`, `weekly_capacity` (seconds), `roles`
  - Trimmed strings; empty `first_name`/`last_name` rejected; email shape
    validated
  - Does **not** expose `access_roles`, permissions, `default_hourly_rate`, or
    `cost_rate`
  - Administrator only (Harvest `403`/`404`/`422` surfaced by the client)

### Docs

- Default User-Agent `m2avc-harvest-mcp/0.6.0 (mn@m2avc.com)` from root
  `package.json`
- `REST_TOOL_NAMES` is 32. CoS live smoke: read user, PATCH a throwaway
  `first_name`, restore the original, prove cleanup with `get_user`

## [0.5.1] - 2026-12-11

URL receipt-upload follow-ups from CodeRabbit on #20. Official remote MCP is
unchanged. Do **not** treat this version bump as a Marketplace publish.

### harvest-rest

- `upload_expense_receipt` URL hops honor `HTTP_PROXY` / `HTTPS_PROXY` /
  `NO_PROXY`. Destination DNS is still validated (private/loopback blocked)
  and the proxy is asked to connect to the first validated address, so DNS
  pinning is kept. SOCKS proxies are rejected. The proxy host is
  operator-configured and is not SSRF-checked.
- A hop deadline that fires mid-body is reported as a timeout, not `aborted`.
- Destination ports use the undici 6.29.2 forbidden-port snapshot (not every
  Node 22 patch matches native fetch); 80/443 remain available.
- Unit tests intercept TCP/DNS and never dial public or TEST-NET addresses.

### Docs

- Default User-Agent `m2avc-harvest-mcp/0.5.1 (mn@m2avc.com)` from root
  `package.json`

## [0.5.0] - 2026-12-10

Expense receipt attach/delete on `harvest-rest`. Official remote MCP is unchanged
(35 tools at `https://api.harvestapp.com/mcp`; `create_expense` / `update_expense`
still do not upload files). Do **not** treat this version bump as a Marketplace
publish.

### harvest-rest tools

- `upload_expense_receipt` (`PATCH /v2/expenses/{id}` multipart `receipt`)
  - Exactly one source: `file_path` (local file readable by the stdio process)
    or `url` (http/https; redirects followed; no Harvest auth headers forwarded)
  - Optional `filename`, `content_type`
  - Magic-byte sniff: `image/jpeg`, `image/png`, `image/gif`, `image/heic`,
    `application/pdf` (extension is not trusted)
  - Size cap 8 MB (Harvest API v2 does not document a receipt size limit)
  - Returns receipt metadata: `url`, `file_name`, `file_size`, `content_type`
- `delete_expense_receipt` (`PATCH` `delete_receipt=true`; `confirm=true`)

### Docs

- Default User-Agent `m2avc-harvest-mcp/0.5.0 (mn@m2avc.com)` from root
  `package.json`
- `docs/API_V2_GAP_MATRIX.md` marks expense receipt multipart as done

## [0.4.0] - 2026-12-02

Estimate write support on `harvest-rest`. Official remote MCP is unchanged (35
tools at `https://api.harvestapp.com/mcp`). Do **not** treat this version bump
as a Marketplace publish.

### harvest-rest tools

- `create_estimate` (`POST /v2/estimates`; `client_id` required; draft)
- `update_estimate` (`PATCH /v2/estimates/{id}`; line items create / update / `_destroy`)
- `delete_estimate` (`DELETE`; `confirm=true`)
- `list_estimate_messages`, `create_estimate_message`, `delete_estimate_message`
- No `preview_estimate_message`: Harvest does not document `GET .../estimates/{id}/messages/new`

### Marketplace security gate

- Estimate email (omit `event_type`) and `event_type=send` stay behind
  `DANGEROUS_SEND=1` + Mike GO, same as invoices
- Event-only `accept` / `decline` / `re-open` are **not** `DANGEROUS_SEND`-gated,
  matching invoice `close` / `draft` / `re-open`: that flag is only the
  live-email / mark-as-sent gate. Mixing those events with `recipients[]` or
  `send_me_a_copy=true` is still gated. They still need explicit user
  confirmation and a matching current estimate state
- Default User-Agent `m2avc-harvest-mcp/0.4.0 (mn@m2avc.com)` from root
  `package.json`

### Docs

- `docs/API_V2_GAP_MATRIX.md` refreshed for estimate writes plus remaining v2
  gaps (expense receipt multipart, project date fields / lock flags, estimate
  item categories, beta expense approve/withdraw, and others)

## [0.3.0] - 2026-09-09

Marketplace republish prep. `harvest-rest` remains the plugin’s single REST
stdio entrypoint. Official remote MCP is unchanged (35 tools at
`https://api.harvestapp.com/mcp`).

### harvest-rest tools

- Invoice update/delete, messages (including preview), and payments
- `list_contacts` helper to resolve invoice email recipients
- User billable rates (list/get/create) and project assignment hourly-rate PATCH
- User cost rates (list/get/create) and invoice item categories (list/get/create)
- Read-only estimates (`list_estimates`, `get_estimate`)

### Marketplace security gate

- `DANGEROUS_SEND` default unset/off; email, `event_type=send`, and payment
  thank-you stay Mike-GO only
- Default User-Agent `m2avc-harvest-mcp/0.3.0 (mn@m2avc.com)` from root
  `package.json`; `HARVEST_USER_AGENT` still overrides
- CI: typecheck, unit tests with send paths disabled, public-safe scan
- CoS runbook: throwaway-draft smoke, PAT vs OAuth least privilege, no secrets
  in committed `mcp.json`

### Harden follow-ups

- MCP cancellation / AbortSignal wiring on Harvest HTTP waits
- Shared ISO date schemas for rate and payment dates
- Administrator-only docs for cost-rate tools
- Finite, positive payment amounts
- Equal `start_date` on cost-rate create requires `confirm_replacement`

### CoS pre-publish smoke

- Expanded live smoke matrix in `servers/harvest-rest/COS-RUNBOOK.md` and
  `VERIFY.md` covering all 22 `REST_TOOL_NAMES` (Required live / Optional live /
  Unit-only gated)
- Automated `e2e-live` remains a subset; it does not replace the matrix
