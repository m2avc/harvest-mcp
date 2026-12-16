# Prove locally — harvest-mcp (2026-12-16)

| Step | Result |
| --- | --- |
| Schema `plugin.json` | PASS (agent-plugins 1.0.0 via jsonschema Draft202012 against live schema) |
| Schema `mcp.json` | PASS (`harvest` streamable-http → `https://api.harvestapp.com/mcp`; `harvest-rest` stdio → `node ${PLUGIN_ROOT}/servers/harvest-rest/dist/index.js`) |
| Skills frontmatter | PASS (`use-harvest-mcp`, `harvest-timers-and-time`, `harvest-projects-clients-tasks`, `harvest-expenses`, `harvest-invoices`, `harvest-estimates`, `harvest-rates-and-assignments`) |
| Official 35-tool map | PASS (all 35 tools named in `skills/use-harvest-mcp/SKILL.md`) |
| harvest-rest tools | PASS (P0 invoice/rates + P1 cost rates/categories + P2 estimates including write/messages + expense receipts + user get/update) — **one** stdio server, **32** `REST_TOOL_NAMES` |
| Unit tests | PASS → `cd servers/harvest-rest && npm test` (invoice + rates paths; no live creds). CI: `.github/workflows/ci.yml` on every PR. |
| Typecheck + bundle | PASS → `npm run typecheck && npm run build` |
| Public-safe scan | PASS (mcp.json, .env.example, COS-RUNBOOK, skills: no tokens / Account IDs / live person names / exact rates) |
| Local install path | PASS → `~/.cursor/plugins/local/harvest-mcp` (real directory copy, not symlink to workspace) when proven on Cursor IDE |
| `@anysphere/cursor-plugins` loader | SKIP on Grok Bot box (package/IDE loader not available the same way as Cursor IDE) |
| Customize / Reload Window | SKIP — Grok Bot does not load `~/.cursor/plugins/local`; Marketplace/dashboard plugins only |
| Live MCP OAuth smoke | SKIP here — host may already have a user Harvest connection separately |
| Live harvest-rest CoS smoke | SKIP in CI — CoS via harvest-rest MCP before merge/publish. Full 32-tool **Pre-publish live smoke matrix** in `servers/harvest-rest/COS-RUNBOOK.md` (not only invoice + payment). Throwaway invoice/estimate drafts on M2 internal client. User smoke: `get_user`, throwaway `first_name` PATCH, restore, prove with `get_user`. No client email. Expense receipt live upload is Optional live (mocked in CI). Mike GO before Marketplace publish. |

## harvest-rest unit coverage (no secrets)

From `servers/harvest-rest`:

```bash
npm ci
npm test
npm run typecheck
npm run build
```

Asserted without calling Harvest:

- `PATCH /v2/invoices/{id}` header + line item create / update / `_destroy`
- `POST /v2/invoices/{id}/messages` with `event_type=send` / email path — **mocked only**, or `DANGEROUS_SEND=1`
- Send path **blocked** when `DANGEROUS_SEND` is unset (default)
- Email path (omit `event_type`) requires recipients or `send_me_a_copy`
- `GET /v2/invoices/{id}/messages/new` preview
- `POST /v2/invoices/{id}/payments` **notes character-for-character** (whitespace, quotes, unicode); `send_thank_you` forced false
- `GET/POST /v2/users/{id}/billable_rates` and GET-by-id
- `PATCH /v2/projects/{id}/user_assignments/{id}` maps `uses_default_rate` → `use_default_rates`
- Default User-Agent `m2avc-harvest-mcp/<semver> (mn@m2avc.com)` from root `package.json`; `HARVEST_USER_AGENT` override; 429 `Retry-After` retry; 4xx/5xx mapping (no token leak)
- `fetchWithTimeout` (default 30s; `timeoutMs: 0` disables) wraps **each** 429 retry attempt
- `delete_invoice` / `delete_invoice_message` / `delete_invoice_payment` require `confirm: true`
- Payment `amount` finite and `> 0`; line items with `_destroy: true` require `id`; payment `inputSchema` is a plain ZodObject
- P1: invoice item categories list/get/create; user cost rates list/get/create (mocked; no live API calls or mutations). Live smoke verification excludes `create_user_cost_rate` and `create_invoice_item_category`.
- P2: estimates list/get/create/update/delete; estimate messages list/create/delete; email/`event_type=send` blocked unless `DANGEROUS_SEND=1`; event-only accept/decline/re-open not send-gated (invoice close/draft/re-open convention); accept/decline/re-open mixed with `recipients` or `send_me_a_copy` is gated. No `preview_estimate_message` (Harvest does not document `GET .../estimates/{id}/messages/new`)
- Expense receipts: `upload_expense_receipt` multipart PATCH with sniffed JPEG/PNG/GIF/HEIC/PDF (8 MB cap; exactly one of `file_path` or `url`; URL fetch follows redirects and does not forward Harvest auth); `delete_expense_receipt` requires `confirm=true` and sends `delete_receipt=true`. Mocked HTTP only.
- Users: `get_user` GET-by-id; `update_user` PATCH body includes only supplied fields; empty update rejected; bad email rejected; `access_roles` / rates not in the schema; Harvest 403/404/422 mapped. Mocked HTTP only.

## Live CoS smoke (optional; do not commit tokens)

See `servers/harvest-rest/COS-RUNBOOK.md` for how CoS connects (`HARVEST_ACCESS_TOKEN`, `HARVEST_ACCOUNT_ID`, `User-Agent`).

**Based on main after user get/update support:** See **Pre-publish live smoke matrix** in `servers/harvest-rest/COS-RUNBOOK.md` for every harvest-rest tool (`REST_TOOL_NAMES`, 32): Required live / Optional live / Unit-only (gated), plus MCP call shapes. Morning CoS before merge of release-affecting tools / before publish is that Required-live set (reads + throwaway-draft non-send mutations + reversible user `first_name` PATCH), not only `update_invoice` + payment notes. Automated `test/e2e-live.test.ts` stays a subset. Cost-rate list/get/create are Administrator only. `create_user_cost_rate`, `create_invoice_item_category`, `upload_expense_receipt`, and `delete_expense_receipt` stay Optional live (excluded from the Required-live bar). `DANGEROUS_SEND` unset (clear inherited env + reload MCP). No client email. **Mike human GO** before Marketplace publish or a public version tag. Rate writes and send paths stay Unit-only unless Mike confirms. A live estimate smoke, if run, must be a clearly named throwaway **draft** on a test client, then deleted; never the send path. Live receipt upload, if run, must be a throwaway expense and a tiny JPEG/PNG/GIF/HEIC/PDF; CI never calls Harvest. Live `update_user`, if run, must restore the original `first_name` and prove it with `get_user`.

Automated invoice e2e (subset of the matrix; does not replace Required-live MCP calls):

Set in the **local environment only**:

- `HARVEST_ACCESS_TOKEN`
- `HARVEST_ACCOUNT_ID`
- `HARVEST_E2E_INVOICE_ID` — **throwaway draft** id (not a live client invoice)
- `HARVEST_E2E_ALLOW_MUTATIONS=1`
- Do **not** set `DANGEROUS_SEND`

Then:

```bash
cd servers/harvest-rest && npm test
```

The live test (`test/e2e-live.test.ts`) will:

1. `update_invoice` (purchase_order stamp) on that draft
2. `create_invoice_payment` with a notes string that must round-trip exactly (`send_thank_you=false`)
3. `delete_invoice_payment` cleanup
4. `delete_invoice` only if `HARVEST_E2E_DELETE_INVOICE=1`

## Note

Proving local install still matters for Cursor IDE. On Grok Bot, confirm packaging via schema + directory layout + `servers/harvest-rest` tests; runtime MCP remains whatever the host already connected until the plugin is installed through dashboard/Marketplace/directory.
