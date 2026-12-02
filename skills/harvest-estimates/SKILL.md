---
name: harvest-estimates
description: >-
  Use when listing, fetching, creating, updating, sending, accepting, declining,
  reopening, or deleting Harvest estimates, or when listing or deleting estimate
  messages. Official remote MCP has no estimate tools; all of this is harvest-rest.
---
# Harvest estimates

Requires `use-harvest-mcp` for auth, the two-server map, and send rules.

Official remote MCP has **no estimate tools**. List, get, create, update, delete, and messages are all on `harvest-rest`.

## Which server

| Action | Server | Tools |
| --- | --- | --- |
| List / get | `harvest-rest` | `list_estimates`, `get_estimate` |
| Create draft | `harvest-rest` | `create_estimate` (`client_id` required) |
| Update headers or line items | `harvest-rest` | `update_estimate` |
| Delete estimate | `harvest-rest` | `delete_estimate` (`confirm=true`) |
| Email, mark sent, accept, decline, re-open | `harvest-rest` | `create_estimate_message` |
| List / delete messages | `harvest-rest` | `list_estimate_messages`, `delete_estimate_message` |
| Recipient emails | `harvest-rest` | `list_contacts` (`client_id`) |

Related: `list_clients`

Harvest does **not** document `GET /v2/estimates/{id}/messages/new`. There is no `preview_estimate_message` tool. Do not call the invoice preview path for an estimate.

## Send vs mark-as-sent vs client-visible state

`create_estimate_message` `POST /v2/estimates/{ESTIMATE_ID}/messages`:

| `event_type` | Allowed current `state` | Effect | Gate |
| --- | --- | --- | --- |
| omitted | draft or sent (as Harvest allows) | Email the estimate. Requires `recipients[]` and/or `send_me_a_copy=true`. | `DANGEROUS_SEND=1` + Mike GO |
| `send` | **draft** only | Mark a draft as sent. Does **not** email. | `DANGEROUS_SEND=1` + Mike GO |
| `accept` | **sent** only | Mark a sent estimate accepted. | Event-only: explicit user confirmation, **not** `DANGEROUS_SEND` (same as invoice `close` / `draft` / `re-open`). Mixing `recipients[]` or `send_me_a_copy=true` is send-gated. |
| `decline` | **sent** only | Mark a sent estimate declined. | Same as `accept`. |
| `re-open` | **accepted** or **declined** | Re-open a closed estimate. | Same as `accept`. |

Optional email fields: `subject`, `body`, `send_me_a_copy`. Estimate messages have no `attach_pdf` / `thank_you` / reminder flags.

**Send gate:** omitting `event_type` (email) and `event_type=send` are blocked unless the host has `DANGEROUS_SEND=1` **and** Mike has GO’d a live send. Smoke / CoS tests use a clearly named throwaway **draft** — do not call the send path against live client estimates.

Never claim sent / emailed / accepted / declined / reopened unless the tool succeeded.

## Create and update line items

`create_estimate` `POST /v2/estimates`:

- Required: `client_id`.
- Optional headers: `number`, `purchase_order`, `tax`, `tax2`, `discount`, `subject`, `notes`, `currency`, `issue_date` (real YYYY-MM-DD).
- `line_items[]` optional. Each create line item requires `kind` + `unit_price`. Optional: `description`, `quantity`, `taxed`, `taxed2`.
- Creates a **draft**. Does not send.

`update_estimate` `PATCH /v2/estimates/{ESTIMATE_ID}`:

- Header fields: `client_id`, `number`, `purchase_order`, `tax`, `tax2`, `discount`, `subject`, `notes`, `currency`, `issue_date`.
- `line_items`:
  - **Create:** omit `id`; include `kind` + `unit_price` (and optional `description`, `quantity`, `taxed`, `taxed2`).
  - **Update:** include existing `id` plus fields to change.
  - **Delete:** `{ "id": LINE_ITEM_ID, "_destroy": true }`.

Omitted fields are left unchanged. `notes` must be forwarded character-for-character.

## Workflow tips

1. Resolve the client with `list_clients` before creating.
2. Confirm amounts, dates, and recipients when ambiguous.
3. Estimate mutations (`create_estimate`, `update_estimate`, deletes, non-send messages) need **explicit user confirmation** before the tool call. Email / `event_type=send` keep the stronger `DANGEROUS_SEND` + Mike GO gate.
4. After any mutation, report ids/state/amounts/event_type returned by the tool — nothing more.
5. Use `list_contacts` when the user says “send to the client’s billing contact” and you do not already have an email.
6. Name CoS throwaways clearly (for example `COS smoke — throwaway DRAFT`) and delete them afterward.

## Do not

- Claim an estimate was sent without a successful `create_estimate_message`
- Email or `event_type=send` on a live client estimate without Mike GO and `DANGEROUS_SEND=1`
- Call `accept` / `decline` / `re-open` without explicit user confirmation and a matching current `state`
- Invent a `preview_estimate_message` or call invoice `messages/new` for an estimate
- Update or delete estimates/messages without explicit user confirmation (`confirm=true` on deletes)
- Fabricate line items or totals when tools fail
- Imply company-specific quoting policy beyond what the user asked in-session
