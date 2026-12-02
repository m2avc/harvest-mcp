import { z } from "zod";

import { assertDangerousSendAllowed } from "../env.js";
import type { HarvestClient } from "../harvest-client.js";

/**
 * POST event_types from Harvest estimate messages.
 * `view` and `invoice` appear on listed messages (client viewed / converted to invoice)
 * but are not valid create parameters.
 */
export const estimateMessageEventTypes = ["send", "accept", "decline", "re-open"] as const;
export type EstimateMessageEventType = (typeof estimateMessageEventTypes)[number];

const eventTypeSchema = z.enum(estimateMessageEventTypes);

export const estimateMessageRecipientSchema = z
  .object({
    name: z.string().optional(),
    email: z.string().min(1),
  })
  .strict();

export const createEstimateMessageInputSchema = z
  .object({
    estimate_id: z.coerce.number().int().positive(),
    event_type: eventTypeSchema.optional(),
    recipients: z.array(estimateMessageRecipientSchema).optional(),
    subject: z.string().optional(),
    body: z.string().optional(),
    send_me_a_copy: z.boolean().optional(),
  })
  .strict();

export const listEstimateMessagesInputSchema = z
  .object({
    estimate_id: z.coerce.number().int().positive(),
    updated_since: z.string().optional(),
    page: z.coerce.number().int().positive().optional(),
    per_page: z.coerce.number().int().min(1).max(2000).optional(),
  })
  .strict();

export const deleteEstimateMessageInputSchema = z
  .object({
    estimate_id: z.coerce.number().int().positive(),
    message_id: z.coerce.number().int().positive(),
    confirm: z.literal(true),
  })
  .strict();

export type CreateEstimateMessageInput = z.infer<typeof createEstimateMessageInputSchema>;
export type EstimateMessageRecipient = z.infer<typeof estimateMessageRecipientSchema>;

export function gatedEstimateSendAction(input: CreateEstimateMessageInput): string {
  switch (input.event_type) {
    case undefined:
      return "create_estimate_message email send (omit event_type)";
    case "send":
      return "create_estimate_message event_type=send";
    case "accept":
    case "decline":
    case "re-open":
      return `create_estimate_message email fields with event_type=${input.event_type}`;
    default: {
      const exhaustive: never = input.event_type;
      throw new Error(`Unsupported estimate message event_type: ${String(exhaustive)}`);
    }
  }
}

export function assertEstimateMessageEventType(eventType: EstimateMessageEventType): void {
  switch (eventType) {
    case "send":
    case "accept":
    case "decline":
    case "re-open":
      return;
    default: {
      const exhaustive: never = eventType;
      throw new Error(`Unsupported estimate message event_type: ${String(exhaustive)}`);
    }
  }
}

export function buildCreateEstimateMessageBody(input: CreateEstimateMessageInput): Record<string, unknown> {
  if (input.event_type !== undefined) {
    assertEstimateMessageEventType(input.event_type);
  } else {
    const hasRecipients = (input.recipients?.length ?? 0) > 0;
    if (!hasRecipients && input.send_me_a_copy !== true) {
      throw new Error(
        "Sending an estimate email (omit event_type) requires recipients[] and/or send_me_a_copy=true. Use event_type=send to mark a draft as sent without emailing.",
      );
    }
  }

  const body: Record<string, unknown> = {};
  if (input.event_type !== undefined) {
    body.event_type = input.event_type;
  }
  if (input.recipients !== undefined) {
    body.recipients = input.recipients.map((recipient) => {
      const item: Record<string, unknown> = { email: recipient.email };
      if (recipient.name !== undefined) {
        item.name = recipient.name;
      }
      return item;
    });
  }
  if (input.subject !== undefined) {
    body.subject = input.subject;
  }
  if (input.body !== undefined) {
    body.body = input.body;
  }
  if (input.send_me_a_copy !== undefined) {
    body.send_me_a_copy = input.send_me_a_copy;
  }
  return body;
}

export async function listEstimateMessages(
  client: HarvestClient,
  input: z.infer<typeof listEstimateMessagesInputSchema>,
): Promise<unknown> {
  return client.request({
    method: "GET",
    path: `/estimates/${input.estimate_id}/messages`,
    query: {
      updated_since: input.updated_since,
      page: input.page,
      per_page: input.per_page,
    },
  });
}

/**
 * Email (omit event_type) and event_type=send match invoice create_invoice_message:
 * both are blocked unless DANGEROUS_SEND=1.
 *
 * Event-only accept / decline / re-open change client-visible state but are
 * **not** gated by DANGEROUS_SEND. That matches invoice close / draft / re-open:
 * the flag is only the live-email / mark-as-sent gate, not every state
 * transition. Mixing those events with recipients[] or send_me_a_copy=true is
 * still gated — Harvest's handling of mixed event+email payloads is undocumented,
 * so the gate does not depend on it. Still require explicit user confirmation
 * before calling, and only when the estimate is already in the matching Harvest
 * state (send: draft; accept/decline: sent; re-open: accepted or declined).
 */
export function isGatedEstimateSend(input: CreateEstimateMessageInput): boolean {
  return (
    input.event_type === undefined ||
    input.event_type === "send" ||
    (input.recipients?.length ?? 0) > 0 ||
    input.send_me_a_copy === true
  );
}

export async function createEstimateMessage(
  client: HarvestClient,
  input: CreateEstimateMessageInput,
  env: NodeJS.ProcessEnv = process.env,
): Promise<unknown> {
  if (isGatedEstimateSend(input)) {
    assertDangerousSendAllowed(gatedEstimateSendAction(input), env);
  }
  return client.request({
    method: "POST",
    path: `/estimates/${input.estimate_id}/messages`,
    body: buildCreateEstimateMessageBody(input),
  });
}

export async function deleteEstimateMessage(
  client: HarvestClient,
  estimateId: number,
  messageId: number,
): Promise<unknown> {
  return client.request({
    method: "DELETE",
    path: `/estimates/${estimateId}/messages/${messageId}`,
  });
}
