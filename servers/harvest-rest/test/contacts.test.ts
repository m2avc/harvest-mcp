import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { listContacts } from "../src/tools/contacts.js";
import { REST_TOOL_NAMES } from "../src/register-tools.js";
import { createMockClient } from "./helpers.js";

describe("list_contacts", () => {
  it("lists contacts filtered by client_id for invoice recipients", async () => {
    const { client, requests } = createMockClient({
      responseBody: { contacts: [{ id: 1, email: "a@example.com", invoice_recipient_status: "recipient" }] },
    });
    await listContacts(client, { client_id: 5735776 });
    assert.equal(requests[0]?.method, "GET");
    assert.equal(requests[0]?.url, "https://api.harvestapp.com/v2/contacts?client_id=5735776");
  });
});

describe("REST tool catalog", () => {
  it("exports invoice and rate REST tool names on the single stdio server", () => {
    assert.deepEqual([...REST_TOOL_NAMES], [
      "update_invoice",
      "delete_invoice",
      "list_invoice_messages",
      "create_invoice_message",
      "preview_invoice_message",
      "delete_invoice_message",
      "list_invoice_payments",
      "create_invoice_payment",
      "delete_invoice_payment",
      "list_contacts",
      "get_user",
      "update_user",
      "list_user_billable_rates",
      "get_user_billable_rate",
      "create_user_billable_rate",
      "list_user_cost_rates",
      "get_user_cost_rate",
      "create_user_cost_rate",
      "list_invoice_item_categories",
      "get_invoice_item_category",
      "create_invoice_item_category",
      "list_estimates",
      "get_estimate",
      "create_estimate",
      "update_estimate",
      "delete_estimate",
      "list_estimate_messages",
      "create_estimate_message",
      "delete_estimate_message",
      "update_project_user_assignment",
      "upload_expense_receipt",
      "delete_expense_receipt",
    ]);
  });
});
