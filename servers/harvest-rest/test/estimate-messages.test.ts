import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { DangerousSendBlockedError } from "../src/env.js";
import {
  buildCreateEstimateMessageBody,
  createEstimateMessage,
  createEstimateMessageInputSchema,
  deleteEstimateMessage,
  deleteEstimateMessageInputSchema,
  isGatedEstimateSend,
  listEstimateMessages,
} from "../src/tools/estimate-messages.js";
import { createMockClient } from "./helpers.js";

const allowSend = { DANGEROUS_SEND: "1" };

describe("create_estimate_message", () => {
  it("blocks event_type=send unless DANGEROUS_SEND=1", async () => {
    const { client, requests } = createMockClient({
      responseBody: { id: 2666237, event_type: "send" },
    });
    const input = createEstimateMessageInputSchema.parse({
      estimate_id: 1439818,
      event_type: "send",
    });
    await assert.rejects(
      () => createEstimateMessage(client, input, {}),
      (error: unknown) => error instanceof DangerousSendBlockedError,
    );
    assert.equal(requests.length, 0);
  });

  it("POSTs event_type=send when DANGEROUS_SEND=1 (mocked; no live email)", async () => {
    const { client, requests } = createMockClient({
      responseBody: { id: 2666237, event_type: "send" },
    });

    const input = createEstimateMessageInputSchema.parse({
      estimate_id: 1439818,
      event_type: "send",
    });
    const result = await createEstimateMessage(client, input, allowSend);

    assert.deepEqual(result, { id: 2666237, event_type: "send" });
    assert.equal(requests[0]?.method, "POST");
    assert.equal(requests[0]?.url, "https://api.harvestapp.com/v2/estimates/1439818/messages");
    assert.deepEqual(requests[0]?.bodyJson, { event_type: "send" });
  });

  it("blocks accept, decline, and re-open when email fields are present unless DANGEROUS_SEND=1", async () => {
    const { client, requests } = createMockClient({
      responseBody: { id: 2, event_type: "accept" },
    });
    await assert.rejects(
      () =>
        createEstimateMessage(
          client,
          createEstimateMessageInputSchema.parse({
            estimate_id: 1439818,
            event_type: "accept",
            recipients: [{ email: "richard@example.com" }],
          }),
          {},
        ),
      (error: unknown) => error instanceof DangerousSendBlockedError,
    );
    await assert.rejects(
      () =>
        createEstimateMessage(
          client,
          createEstimateMessageInputSchema.parse({
            estimate_id: 1439818,
            event_type: "decline",
            send_me_a_copy: true,
          }),
          {},
        ),
      (error: unknown) => error instanceof DangerousSendBlockedError,
    );
    assert.equal(requests.length, 0);
  });

  it("supports accept, decline, and re-open without DANGEROUS_SEND", async () => {
    for (const event_type of ["accept", "decline", "re-open"] as const) {
      const body = buildCreateEstimateMessageBody(
        createEstimateMessageInputSchema.parse({ estimate_id: 1, event_type }),
      );
      assert.deepEqual(body, { event_type });
      assert.equal(
        isGatedEstimateSend(createEstimateMessageInputSchema.parse({ estimate_id: 1, event_type })),
        false,
      );
    }

    const { client, requests } = createMockClient({
      responseBody: { id: 2, event_type: "accept" },
    });
    await createEstimateMessage(
      client,
      createEstimateMessageInputSchema.parse({ estimate_id: 1439818, event_type: "accept" }),
      {},
    );
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0]?.bodyJson, { event_type: "accept" });
  });

  it("blocks email (omit event_type) unless DANGEROUS_SEND=1", async () => {
    const { client, requests } = createMockClient({
      responseBody: { id: 1, event_type: null },
    });
    const input = createEstimateMessageInputSchema.parse({
      estimate_id: 1439818,
      recipients: [{ name: "Richard Roe", email: "richard@example.com" }],
    });
    await assert.rejects(
      () => createEstimateMessage(client, input, {}),
      (error: unknown) => error instanceof DangerousSendBlockedError,
    );
    assert.equal(requests.length, 0);
  });

  it("emails the estimate when event_type is omitted, recipients are present, and DANGEROUS_SEND=1 (mocked)", async () => {
    const { client, requests } = createMockClient({
      responseBody: { id: 2666236, event_type: null, subject: "Estimate #1001" },
    });

    const input = createEstimateMessageInputSchema.parse({
      estimate_id: 1439818,
      subject: "Estimate #1001",
      body: "Here is our estimate.",
      send_me_a_copy: true,
      recipients: [{ name: "Richard Roe", email: "richard@example.com" }],
    });
    await createEstimateMessage(client, input, allowSend);

    assert.deepEqual(requests[0]?.bodyJson, {
      recipients: [{ name: "Richard Roe", email: "richard@example.com" }],
      subject: "Estimate #1001",
      body: "Here is our estimate.",
      send_me_a_copy: true,
    });
    assert.equal(Object.hasOwn(requests[0]?.bodyJson as object, "event_type"), false);
  });

  it("rejects an email send with no recipients and send_me_a_copy not true", () => {
    assert.throws(
      () =>
        buildCreateEstimateMessageBody(
          createEstimateMessageInputSchema.parse({
            estimate_id: 1,
            subject: "Hi",
          }),
        ),
      /recipients/,
    );
  });
});

describe("list / delete estimate messages", () => {
  it("lists and deletes messages on the documented paths", async () => {
    const { client, requests } = createMockClient({ responseBody: { estimate_messages: [] } });
    await listEstimateMessages(client, { estimate_id: 9, per_page: 50 });
    await deleteEstimateMessage(client, 9, 2666240);

    assert.equal(requests[0]?.method, "GET");
    assert.equal(requests[0]?.url, "https://api.harvestapp.com/v2/estimates/9/messages?per_page=50");
    assert.equal(requests[1]?.method, "DELETE");
    assert.equal(requests[1]?.url, "https://api.harvestapp.com/v2/estimates/9/messages/2666240");
  });

  it("requires confirm=true to delete a message", () => {
    assert.equal(
      deleteEstimateMessageInputSchema.safeParse({ estimate_id: 9, message_id: 1 }).success,
      false,
    );
    assert.equal(
      deleteEstimateMessageInputSchema.safeParse({ estimate_id: 9, message_id: 1, confirm: true }).success,
      true,
    );
  });
});
