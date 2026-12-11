---
name: harvest-expenses
description: >-
  Use when listing expense categories, listing or fetching expenses,
  creating/updating expenses, or uploading/deleting an expense receipt.
---
# Harvest expenses

Requires the Harvest MCP (`use-harvest-mcp` for auth and permissions).

## Tools in this skill

Official MCP: `list_expense_categories`, `list_expenses`, `get_expense`, `create_expense`, `update_expense`

harvest-rest: `upload_expense_receipt`, `delete_expense_receipt`

Related: `list_projects` (resolve project before creating an expense)

## Intents → tools

| Intent | Tool |
| --- | --- |
| What categories exist? | `list_expense_categories` |
| Review expenses | `list_expenses` (filters as supported) |
| One expense detail | `get_expense` |
| Log a new expense | `create_expense` (project, category, date, amount/notes as required) |
| Fix an expense | `update_expense` |
| Attach a receipt | `upload_expense_receipt` (`harvest-rest`; `file_path` **or** `url`) |
| Remove a receipt | `delete_expense_receipt` (`harvest-rest`; `confirm=true`) |

## Workflow tips

1. Call `list_expense_categories` before creating if the category is unclear.
2. Resolve the project with `list_projects` (or assignments) before `create_expense`.
3. Confirm amount, date, project, category, and notes after create/update.
4. Do not invent receipt URLs or costs when the tool fails — report the error.

## Receipts

Official `create_expense` / `update_expense` do **not** upload receipts. Use harvest-rest `upload_expense_receipt`:

- Exactly one source: `file_path` (a local file the harvest-rest process can read) **or** `url` (http/https). Redirects are followed so OneDrive/SharePoint direct-download links and pre-signed URLs work. Harvest auth headers are **not** forwarded to the URL. Loopback, private, link-local, unique-local, and metadata destinations are rejected on the initial URL and every redirect. Each hop connects only to the address validated for that host (Host / TLS SNI stay on the original hostname). Destination ports follow the undici 6.29.2 forbidden-port snapshot (80/443 remain allowed). `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` are honored: the proxy is CONNECT-tunneled to the first validated destination IP (DNS pinning through the proxy). SOCKS proxies are rejected. The proxy host itself is operator-configured and is not treated as a receipt destination.
- Optional `filename` and `content_type`. Type is sniffed from magic bytes (`image/jpeg`, `image/png`, `image/gif`, `image/heic`, `application/pdf`). Do not trust the extension.
- Size cap 8 MB. Harvest API v2 does not document a receipt size limit.
- Returns receipt metadata: `url`, `file_name`, `file_size`, `content_type`. Do not invent a receipt URL if the tool fails.

`delete_expense_receipt` sends `delete_receipt=true` and requires `confirm=true` after explicit user confirmation.

Expense `is_locked` / `locked_reason` are computed (invoiced, approved, archived, or related project/person constraints). They are not write parameters.

Beta Harvest endpoints `POST /v2/expenses/{id}/approve` and `/withdraw` are not on official MCP or harvest-rest.

## Do not

- Create expenses without clear user intent and amount/date context
- Fabricate category or project IDs
- Claim reimbursement status the MCP did not return
- Claim a receipt was attached unless `upload_expense_receipt` succeeded
