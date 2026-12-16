import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { HarvestConfigError } from "../src/env.js";
import { HarvestApiError } from "../src/harvest-client.js";
import {
  EMPTY_UPDATE_USER_MESSAGE,
  buildUpdateUserBody,
  getUser,
  getUserInputSchema,
  updateUser,
  updateUserFieldsSchema,
  updateUserInputSchema,
} from "../src/tools/users.js";
import { createMockClient } from "./helpers.js";

const USER_FIXTURE = {
  id: 3230547,
  first_name: "Pat",
  last_name: "Lee",
  email: "pat.lee@example.com",
  telephone: "",
  timezone: "Eastern Time (US & Canada)",
  is_contractor: false,
  is_active: true,
  weekly_capacity: 126000,
  roles: ["Designer"],
};

describe("get_user", () => {
  it("GETs /v2/users/{USER_ID}", async () => {
    const { client, requests } = createMockClient({ responseBody: USER_FIXTURE });
    const result = (await getUser(client, getUserInputSchema.parse({ user_id: "3230547" }))) as {
      id: number;
    };
    assert.equal(result.id, 3230547);
    assert.equal(requests[0]?.method, "GET");
    assert.equal(requests[0]?.url, "https://api.harvestapp.com/v2/users/3230547");
    assert.equal(requests[0]?.bodyJson, undefined);
  });

  it("requires a positive user_id", () => {
    assert.equal(getUserInputSchema.safeParse({}).success, false);
    assert.equal(getUserInputSchema.safeParse({ user_id: 0 }).success, false);
    assert.equal(getUserInputSchema.safeParse({ user_id: -1 }).success, false);
    assert.equal(getUserInputSchema.safeParse({ user_id: 3230547 }).success, true);
  });

  it("rejects nonnumeric user_id values that coerce would turn into numbers", () => {
    assert.equal(getUserInputSchema.safeParse({ user_id: true }).success, false);
    assert.equal(getUserInputSchema.safeParse({ user_id: false }).success, false);
    assert.equal(getUserInputSchema.safeParse({ user_id: null }).success, false);
    assert.equal(getUserInputSchema.safeParse({ user_id: "" }).success, false);
    assert.equal(getUserInputSchema.parse({ user_id: "3230547" }).user_id, 3230547);
  });
});

describe("update_user", () => {
  it("PATCHes /v2/users/{USER_ID} with only supplied fields", async () => {
    const { client, requests } = createMockClient({
      responseBody: { ...USER_FIXTURE, first_name: "Alex", last_name: "Kim" },
    });

    const input = updateUserInputSchema.parse({
      user_id: "3230547",
      first_name: "Alex",
      last_name: "Kim",
    });
    const result = (await updateUser(client, input)) as { first_name: string; last_name: string };

    assert.equal(result.first_name, "Alex");
    assert.equal(requests[0]?.method, "PATCH");
    assert.equal(requests[0]?.url, "https://api.harvestapp.com/v2/users/3230547");
    assert.deepEqual(requests[0]?.bodyJson, { first_name: "Alex", last_name: "Kim" });
    assert.equal("email" in (requests[0]?.bodyJson as object), false);
    assert.equal("user_id" in (requests[0]?.bodyJson as object), false);
  });

  it("sends email when supplied and omits unset header fields", () => {
    const body = buildUpdateUserBody(
      updateUserInputSchema.parse({
        user_id: 1,
        email: "  alex.kim@example.com  ",
      }),
    );
    assert.deepEqual(body, { email: "alex.kim@example.com" });
  });

  it("includes optional flags, weekly_capacity, roles, telephone, and timezone only when set", async () => {
    const { client, requests } = createMockClient({ responseBody: USER_FIXTURE });
    await updateUser(
      client,
      updateUserInputSchema.parse({
        user_id: 3230547,
        telephone: "  555-0100  ",
        timezone: "  Pacific Time (US & Canada)  ",
        has_access_to_all_future_projects: true,
        is_contractor: false,
        is_active: true,
        weekly_capacity: 144000,
        roles: ["  Product Team  "],
      }),
    );
    assert.deepEqual(requests[0]?.bodyJson, {
      telephone: "555-0100",
      timezone: "Pacific Time (US & Canada)",
      has_access_to_all_future_projects: true,
      is_contractor: false,
      is_active: true,
      weekly_capacity: 144000,
      roles: ["Product Team"],
    });
  });

  it("rejects an empty update", () => {
    const parsed = updateUserInputSchema.safeParse({ user_id: 3230547 });
    assert.equal(parsed.success, false);
    if (!parsed.success) {
      assert.match(parsed.error.issues[0]?.message ?? "", /at least one field to update/);
    }

    assert.throws(
      () => buildUpdateUserBody({ user_id: 3230547 }),
      (error: unknown) => error instanceof HarvestConfigError && error.message === EMPTY_UPDATE_USER_MESSAGE,
    );
  });

  it("trims names and rejects empty first_name or last_name", () => {
    assert.equal(updateUserInputSchema.safeParse({ user_id: 1, first_name: "  Alex  " }).success, true);
    assert.equal(updateUserInputSchema.safeParse({ user_id: 1, first_name: "" }).success, false);
    assert.equal(updateUserInputSchema.safeParse({ user_id: 1, first_name: "   " }).success, false);
    assert.equal(updateUserInputSchema.safeParse({ user_id: 1, last_name: "" }).success, false);
    assert.equal(updateUserInputSchema.safeParse({ user_id: 1, last_name: "   " }).success, false);

    const trimmed = updateUserInputSchema.parse({ user_id: 1, first_name: "  Alex  ", last_name: "  Kim  " });
    assert.deepEqual(buildUpdateUserBody(trimmed), { first_name: "Alex", last_name: "Kim" });
  });

  it("rejects nonnumeric weekly_capacity that coerce would turn into 0, and keeps explicit 0", () => {
    assert.equal(updateUserInputSchema.safeParse({ user_id: 1, weekly_capacity: false }).success, false);
    assert.equal(updateUserInputSchema.safeParse({ user_id: 1, weekly_capacity: null }).success, false);
    assert.equal(updateUserInputSchema.safeParse({ user_id: 1, weekly_capacity: "" }).success, false);
    assert.equal(updateUserInputSchema.safeParse({ user_id: 1, weekly_capacity: true }).success, false);
    const zero = updateUserInputSchema.parse({ user_id: 1, weekly_capacity: 0 });
    assert.deepEqual(buildUpdateUserBody(zero), { weekly_capacity: 0 });
    const fromString = updateUserInputSchema.parse({ user_id: 1, weekly_capacity: "144000" });
    assert.deepEqual(buildUpdateUserBody(fromString), { weekly_capacity: 144000 });
  });

  it("rejects a bad email", () => {
    assert.equal(updateUserInputSchema.safeParse({ user_id: 1, email: "not-an-email" }).success, false);
    assert.equal(updateUserInputSchema.safeParse({ user_id: 1, email: "foo@" }).success, false);
    assert.equal(updateUserInputSchema.safeParse({ user_id: 1, email: "" }).success, false);
    assert.equal(updateUserInputSchema.safeParse({ user_id: 1, email: "   " }).success, false);
    assert.equal(updateUserInputSchema.safeParse({ user_id: 1, email: "pat.lee@example.com" }).success, true);
  });

  it("rejects access_roles, permissions, and billing/rate fields", () => {
    assert.equal(
      updateUserFieldsSchema.safeParse({ user_id: 1, first_name: "Alex", access_roles: ["administrator"] }).success,
      false,
    );
    assert.equal(
      updateUserFieldsSchema.safeParse({ user_id: 1, first_name: "Alex", permissions_profile: "member" }).success,
      false,
    );
    assert.equal(
      updateUserFieldsSchema.safeParse({ user_id: 1, first_name: "Alex", default_hourly_rate: 100 }).success,
      false,
    );
    assert.equal(updateUserFieldsSchema.safeParse({ user_id: 1, first_name: "Alex", cost_rate: 50 }).success, false);
  });

  it("surfaces Harvest 403/404/422 without leaking the token", async () => {
    const cases: Array<{ status: number; body: unknown; expect: RegExp }> = [
      { status: 403, body: { message: "Forbidden" }, expect: /Forbidden/ },
      { status: 404, body: { error: "Not found" }, expect: /Not Found/ },
      {
        status: 422,
        body: { errors: { email: ["has already been taken"] } },
        expect: /has already been taken/,
      },
    ];

    for (const item of cases) {
      const { client, requests } = createMockClient({
        status: item.status,
        responseBody: item.body,
      });

      await assert.rejects(
        () => updateUser(client, updateUserInputSchema.parse({ user_id: 3230547, first_name: "Alex" })),
        (error: unknown) => {
          assert.ok(error instanceof HarvestApiError);
          assert.equal(error.status, item.status);
          assert.match(error.message, item.expect);
          assert.match(error.message, new RegExp(`Harvest API ${item.status}`));
          assert.doesNotMatch(error.message, /test-token/);
          return true;
        },
      );
      assert.equal(requests[0]?.method, "PATCH");
      assert.equal(requests[0]?.url, "https://api.harvestapp.com/v2/users/3230547");
      assert.equal(requests[0]?.headers.authorization, "Bearer test-token");
    }
  });
});
