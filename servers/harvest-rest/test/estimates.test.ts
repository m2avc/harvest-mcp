import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildCreateEstimateBody,
  buildUpdateEstimateBody,
  createEstimate,
  createEstimateInputSchema,
  createEstimateLineItemSchema,
  deleteEstimate,
  deleteEstimateInputSchema,
  estimateLineItemSchema,
  getEstimate,
  listEstimates,
  listEstimatesInputSchema,
  updateEstimate,
  updateEstimateInputSchema,
} from "../src/tools/estimates.js";
import { createMockClient } from "./helpers.js";

describe("estimates", () => {
  it("lists estimates with documented filters", async () => {
    const { client, requests } = createMockClient({
      responseBody: { estimates: [{ id: 1439818, state: "draft" }], total_entries: 1 },
    });
    await listEstimates(client, { client_id: 5735776, state: "draft", per_page: 10 });
    assert.equal(requests[0]?.method, "GET");
    assert.equal(
      requests[0]?.url,
      "https://api.harvestapp.com/v2/estimates?client_id=5735776&state=draft&per_page=10",
    );
  });

  it("retrieves one estimate", async () => {
    const { client, requests } = createMockClient({ responseBody: { id: 1439818, client_key: "abc" } });
    const result = (await getEstimate(client, { estimate_id: 1439818 })) as { id: number };
    assert.equal(result.id, 1439818);
    assert.equal(requests[0]?.url, "https://api.harvestapp.com/v2/estimates/1439818");
  });

  it("rejects an unknown estimate state", () => {
    const parsed = listEstimatesInputSchema.safeParse({ state: "open" });
    assert.equal(parsed.success, false);
  });

  it("accepts real calendar from/to dates including future dates", () => {
    assert.equal(
      listEstimatesInputSchema.safeParse({ from: "2020-01-01", to: "2099-12-31" }).success,
      true,
    );
  });

  it("rejects invalid from/to calendar dates", () => {
    assert.equal(listEstimatesInputSchema.safeParse({ from: "05/05/2020" }).success, false);
    assert.equal(listEstimatesInputSchema.safeParse({ to: "2026-02-30" }).success, false);
  });

  it("accepts updated_since as an ISO datetime with offset", () => {
    assert.equal(
      listEstimatesInputSchema.safeParse({ updated_since: "2026-01-01T00:00:00Z" }).success,
      true,
    );
  });

  it("rejects updated_since that is not an ISO datetime", () => {
    assert.equal(listEstimatesInputSchema.safeParse({ updated_since: "not-a-date" }).success, false);
    assert.equal(listEstimatesInputSchema.safeParse({ updated_since: "2026-01-01" }).success, false);
  });
});

describe("create_estimate", () => {
  it("requires client_id", () => {
    assert.equal(createEstimateInputSchema.safeParse({ subject: "Quote" }).success, false);
    assert.equal(createEstimateInputSchema.safeParse({ client_id: 5735774 }).success, true);
  });

  it("requires kind and unit_price on create line items", () => {
    assert.equal(createEstimateLineItemSchema.safeParse({ description: "No kind" }).success, false);
    assert.equal(createEstimateLineItemSchema.safeParse({ kind: "Service" }).success, false);
    assert.equal(
      createEstimateLineItemSchema.safeParse({ kind: "Service", unit_price: 5000 }).success,
      true,
    );
  });

  it("POSTs header fields and line items", async () => {
    const { client, requests } = createMockClient({
      responseBody: { id: 1439827, state: "draft", subject: "ABC Project Quote" },
    });

    const input = createEstimateInputSchema.parse({
      client_id: "5735774",
      subject: "ABC Project Quote",
      purchase_order: "PO-1",
      tax: 5,
      tax2: 2,
      discount: 10,
      notes: "Some notes about the estimate",
      currency: "USD",
      issue_date: "2017-06-01",
      line_items: [
        {
          kind: "Service",
          description: "ABC Project Quote",
          quantity: 1,
          unit_price: 5000,
          taxed: true,
          taxed2: false,
        },
      ],
    });

    const result = await createEstimate(client, input);
    assert.deepEqual(result, { id: 1439827, state: "draft", subject: "ABC Project Quote" });
    assert.equal(requests[0]?.method, "POST");
    assert.equal(requests[0]?.url, "https://api.harvestapp.com/v2/estimates");
    assert.deepEqual(requests[0]?.bodyJson, {
      client_id: 5735774,
      subject: "ABC Project Quote",
      purchase_order: "PO-1",
      tax: 5,
      tax2: 2,
      discount: 10,
      notes: "Some notes about the estimate",
      currency: "USD",
      issue_date: "2017-06-01",
      line_items: [
        {
          kind: "Service",
          description: "ABC Project Quote",
          quantity: 1,
          unit_price: 5000,
          taxed: true,
          taxed2: false,
        },
      ],
    });
  });

  it("omits unset header fields on create", () => {
    const body = buildCreateEstimateBody(createEstimateInputSchema.parse({ client_id: 1, subject: "Only subject" }));
    assert.deepEqual(body, { client_id: 1, subject: "Only subject" });
  });

  it("rejects an invalid issue_date", () => {
    assert.equal(
      createEstimateInputSchema.safeParse({ client_id: 1, issue_date: "2026-02-30" }).success,
      false,
    );
  });
});

describe("update_estimate", () => {
  it("PATCHes header fields and line item create/update/_destroy semantics", async () => {
    const { client, requests } = createMockClient({
      responseBody: { id: 1439827, purchase_order: "2345" },
    });

    const input = updateEstimateInputSchema.parse({
      estimate_id: "1439827",
      purchase_order: "2345",
      subject: "ABC Project Quote",
      line_items: [
        { kind: "Service", description: "New line", unit_price: 1000 },
        { id: 53339199, description: "Updated line", unit_price: 5000 },
        { id: 53339200, _destroy: true },
      ],
    });

    const result = await updateEstimate(client, input);
    assert.deepEqual(result, { id: 1439827, purchase_order: "2345" });
    assert.equal(requests[0]?.method, "PATCH");
    assert.equal(requests[0]?.url, "https://api.harvestapp.com/v2/estimates/1439827");
    assert.deepEqual(requests[0]?.bodyJson, {
      purchase_order: "2345",
      subject: "ABC Project Quote",
      line_items: [
        { kind: "Service", description: "New line", unit_price: 1000 },
        { id: 53339199, description: "Updated line", unit_price: 5000 },
        { id: 53339200, _destroy: true },
      ],
    });
  });

  it("omits unset header fields so Harvest leaves them unchanged", () => {
    const body = buildUpdateEstimateBody(
      updateEstimateInputSchema.parse({
        estimate_id: 1,
        notes: "Only notes",
      }),
    );
    assert.deepEqual(body, { notes: "Only notes" });
  });

  it("preserves multi-line estimate notes character-for-character", async () => {
    const notes = "  COS smoke — keep  verbatim\n\t#ref  ";
    const { client, requests } = createMockClient({
      responseBody: { id: 9, notes },
    });
    await updateEstimate(client, updateEstimateInputSchema.parse({ estimate_id: 9, notes }));
    const sent = requests[0]?.bodyJson as { notes: string };
    assert.equal(sent.notes, notes);
    assert.notEqual(sent.notes, sent.notes.trim());
  });

  it("requires a valid id on line items with _destroy=true", () => {
    assert.equal(estimateLineItemSchema.safeParse({ _destroy: true }).success, false);
    assert.equal(estimateLineItemSchema.safeParse({ id: 53339199, _destroy: true }).success, true);
  });
});

describe("delete_estimate", () => {
  it("DELETEs /v2/estimates/{id}", async () => {
    const { client, requests } = createMockClient({ status: 200, responseText: "" });
    const result = await deleteEstimate(client, 1439827);
    assert.deepEqual(result, { ok: true, status: 200 });
    assert.equal(requests[0]?.method, "DELETE");
    assert.equal(requests[0]?.url, "https://api.harvestapp.com/v2/estimates/1439827");
    assert.equal(requests[0]?.bodyText, undefined);
  });

  it("requires confirm=true to delete an estimate", () => {
    assert.equal(deleteEstimateInputSchema.safeParse({ estimate_id: 1 }).success, false);
    assert.equal(deleteEstimateInputSchema.safeParse({ estimate_id: 1, confirm: true }).success, true);
  });
});
