import { z } from "zod";

import { HarvestConfigError } from "../env.js";
import type { HarvestClient } from "../harvest-client.js";

const UPDATE_USER_KEYS = [
  "first_name",
  "last_name",
  "email",
  "telephone",
  "timezone",
  "has_access_to_all_future_projects",
  "is_contractor",
  "is_active",
  "weekly_capacity",
  "roles",
] as const;

/** Number or digit string only — booleans, null, and "" must not coerce into ids. */
const userIdSchema = z
  .union([z.number(), z.string().regex(/^[1-9]\d*$/)])
  .pipe(z.coerce.number().int().positive());

/** Explicit 0 is valid capacity; false/null/"" must not become 0 via coercion. */
const weeklyCapacitySchema = z
  .union([z.number(), z.string().regex(/^\d+$/)])
  .pipe(z.coerce.number().int().nonnegative());

export const getUserInputSchema = z
  .object({
    user_id: userIdSchema,
  })
  .strict();

/**
 * Plain ZodObject for MCP SDK introspection (`registerTool` inputSchema).
 * Does not change access_roles, permissions, default_hourly_rate, or cost_rate.
 */
export const updateUserFieldsSchema = z
  .object({
    user_id: userIdSchema,
    first_name: z.string().trim().min(1).optional(),
    last_name: z.string().trim().min(1).optional(),
    email: z.string().trim().email().optional(),
    telephone: z.string().trim().optional(),
    timezone: z.string().trim().optional(),
    has_access_to_all_future_projects: z.boolean().optional(),
    is_contractor: z.boolean().optional(),
    is_active: z.boolean().optional(),
    weekly_capacity: weeklyCapacitySchema.optional(),
    roles: z.array(z.string().trim().min(1)).optional(),
  })
  .strict();

export const EMPTY_UPDATE_USER_MESSAGE =
  "Provide at least one field to update: first_name, last_name, email, telephone, timezone, has_access_to_all_future_projects, is_contractor, is_active, weekly_capacity, or roles";

/** Refined schema — run in the tool handler, not as `inputSchema`. */
export const updateUserInputSchema = updateUserFieldsSchema.superRefine((value, ctx) => {
  if (!hasUpdatableUserField(value)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: EMPTY_UPDATE_USER_MESSAGE,
    });
  }
});

export type GetUserInput = z.infer<typeof getUserInputSchema>;
export type UpdateUserInput = z.infer<typeof updateUserInputSchema>;

export function hasUpdatableUserField(
  input: Pick<UpdateUserInput, (typeof UPDATE_USER_KEYS)[number]>,
): boolean {
  return UPDATE_USER_KEYS.some((key) => input[key] !== undefined);
}

export function buildUpdateUserBody(input: UpdateUserInput): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const key of UPDATE_USER_KEYS) {
    const value = input[key];
    if (value !== undefined) {
      body[key] = value;
    }
  }
  if (Object.keys(body).length === 0) {
    throw new HarvestConfigError(EMPTY_UPDATE_USER_MESSAGE);
  }
  return body;
}

export async function getUser(client: HarvestClient, input: GetUserInput): Promise<unknown> {
  return client.request({
    method: "GET",
    path: `/users/${input.user_id}`,
  });
}

export async function updateUser(client: HarvestClient, input: UpdateUserInput): Promise<unknown> {
  return client.request({
    method: "PATCH",
    path: `/users/${input.user_id}`,
    body: buildUpdateUserBody(input),
  });
}
