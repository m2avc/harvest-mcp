import { z } from "zod";

import type { HarvestClient } from "../harvest-client.js";
import { isRealIsoDate } from "./iso-date.js";

const estimateStateSchema = z.enum(["draft", "sent", "accepted", "declined"]);

/** YYYY-MM-DD calendar date for estimate `from`/`to`/`issue_date`. Allows future dates; do not reuse isoDateSchema. */
const estimateCalendarDateSchema = z
  .string()
  .refine(isRealIsoDate, "must be a real YYYY-MM-DD calendar date");

export const listEstimatesInputSchema = z
  .object({
    client_id: z.coerce.number().int().positive().optional(),
    updated_since: z.string().datetime({ offset: true }).optional(),
    from: estimateCalendarDateSchema.optional(),
    to: estimateCalendarDateSchema.optional(),
    state: estimateStateSchema.optional(),
    page: z.coerce.number().int().positive().optional(),
    per_page: z.coerce.number().int().min(1).max(2000).optional(),
  })
  .strict();

export const getEstimateInputSchema = z
  .object({
    estimate_id: z.coerce.number().int().positive(),
  })
  .strict();

/** Line item on POST /v2/estimates. Harvest requires kind + unit_price; omit id. */
export const createEstimateLineItemSchema = z
  .object({
    kind: z.string().min(1),
    description: z.string().optional(),
    quantity: z.number().optional(),
    unit_price: z.number(),
    taxed: z.boolean().optional(),
    taxed2: z.boolean().optional(),
  })
  .strict();

/**
 * Line item on PATCH /v2/estimates/{id}.
 * Omit id to create; send id to update; send id + _destroy=true to delete.
 */
export const estimateLineItemSchema = z
  .object({
    id: z.coerce.number().int().positive().optional(),
    kind: z.string().optional(),
    description: z.string().optional(),
    quantity: z.number().optional(),
    unit_price: z.number().optional(),
    taxed: z.boolean().optional(),
    taxed2: z.boolean().optional(),
    _destroy: z.boolean().optional(),
  })
  .strict()
  .superRefine((item, ctx) => {
    if (item._destroy === true && item.id === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Line items with _destroy=true must include a valid id.",
        path: ["id"],
      });
    }
  });

const estimateHeaderFieldsSchema = z.object({
  client_id: z.coerce.number().int().positive().optional(),
  number: z.string().optional(),
  purchase_order: z.string().optional(),
  tax: z.number().optional(),
  tax2: z.number().optional(),
  discount: z.number().optional(),
  subject: z.string().optional(),
  notes: z.string().optional(),
  currency: z.string().optional(),
  issue_date: estimateCalendarDateSchema.optional(),
});

export const createEstimateInputSchema = estimateHeaderFieldsSchema
  .extend({
    client_id: z.coerce.number().int().positive(),
    line_items: z.array(createEstimateLineItemSchema).optional(),
  })
  .strict();

export const updateEstimateInputSchema = estimateHeaderFieldsSchema
  .extend({
    estimate_id: z.coerce.number().int().positive(),
    line_items: z.array(estimateLineItemSchema).optional(),
  })
  .strict();

export const deleteEstimateInputSchema = z
  .object({
    estimate_id: z.coerce.number().int().positive(),
    confirm: z.literal(true),
  })
  .strict();

export type ListEstimatesInput = z.infer<typeof listEstimatesInputSchema>;
export type GetEstimateInput = z.infer<typeof getEstimateInputSchema>;
export type CreateEstimateInput = z.infer<typeof createEstimateInputSchema>;
export type UpdateEstimateInput = z.infer<typeof updateEstimateInputSchema>;
export type CreateEstimateLineItemInput = z.infer<typeof createEstimateLineItemSchema>;
export type EstimateLineItemInput = z.infer<typeof estimateLineItemSchema>;

const ESTIMATE_HEADER_KEYS = [
  "client_id",
  "number",
  "purchase_order",
  "tax",
  "tax2",
  "discount",
  "subject",
  "notes",
  "currency",
  "issue_date",
] as const;

function copyEstimateHeaders(
  input: Partial<Pick<CreateEstimateInput, (typeof ESTIMATE_HEADER_KEYS)[number]>>,
): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const key of ESTIMATE_HEADER_KEYS) {
    const value = input[key];
    if (value !== undefined) {
      body[key] = value;
    }
  }
  return body;
}

export function toEstimateLineItemPayload(
  item: CreateEstimateLineItemInput | EstimateLineItemInput,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  if ("id" in item && item.id !== undefined) {
    payload.id = item.id;
  }
  if (item.kind !== undefined) {
    payload.kind = item.kind;
  }
  if (item.description !== undefined) {
    payload.description = item.description;
  }
  if (item.quantity !== undefined) {
    payload.quantity = item.quantity;
  }
  if (item.unit_price !== undefined) {
    payload.unit_price = item.unit_price;
  }
  if (item.taxed !== undefined) {
    payload.taxed = item.taxed;
  }
  if (item.taxed2 !== undefined) {
    payload.taxed2 = item.taxed2;
  }
  if ("_destroy" in item && item._destroy !== undefined) {
    payload._destroy = item._destroy;
  }
  return payload;
}

export function buildCreateEstimateBody(input: CreateEstimateInput): Record<string, unknown> {
  const body = copyEstimateHeaders(input);
  if (input.line_items !== undefined) {
    body.line_items = input.line_items.map(toEstimateLineItemPayload);
  }
  return body;
}

export function buildUpdateEstimateBody(input: UpdateEstimateInput): Record<string, unknown> {
  const body = copyEstimateHeaders(input);
  if (input.line_items !== undefined) {
    body.line_items = input.line_items.map(toEstimateLineItemPayload);
  }
  return body;
}

export async function listEstimates(client: HarvestClient, input: ListEstimatesInput): Promise<unknown> {
  return client.request({
    method: "GET",
    path: "/estimates",
    query: {
      client_id: input.client_id,
      updated_since: input.updated_since,
      from: input.from,
      to: input.to,
      state: input.state,
      page: input.page,
      per_page: input.per_page,
    },
  });
}

export async function getEstimate(client: HarvestClient, input: GetEstimateInput): Promise<unknown> {
  return client.request({
    method: "GET",
    path: `/estimates/${input.estimate_id}`,
  });
}

export async function createEstimate(client: HarvestClient, input: CreateEstimateInput): Promise<unknown> {
  return client.request({
    method: "POST",
    path: "/estimates",
    body: buildCreateEstimateBody(input),
  });
}

export async function updateEstimate(client: HarvestClient, input: UpdateEstimateInput): Promise<unknown> {
  return client.request({
    method: "PATCH",
    path: `/estimates/${input.estimate_id}`,
    body: buildUpdateEstimateBody(input),
  });
}

export async function deleteEstimate(client: HarvestClient, estimateId: number): Promise<unknown> {
  return client.request({
    method: "DELETE",
    path: `/estimates/${estimateId}`,
  });
}
