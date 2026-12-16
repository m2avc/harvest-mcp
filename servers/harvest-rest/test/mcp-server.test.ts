import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { HarvestClient } from "../src/harvest-client.js";
import { registerHarvestRestTools, REST_TOOL_NAMES } from "../src/register-tools.js";
import { PACKAGE_VERSION } from "../src/version.js";
import { VERBATIM_PAYMENT_NOTES } from "./helpers.js";

async function connectHarvestRest(fetchImpl: typeof fetch): Promise<{
  mcpClient: Client;
  server: McpServer;
}> {
  const harvestClient = new HarvestClient({
    accessToken: "test-token",
    accountId: "1",
    userAgent: "harvest-rest-tests (test@example.com)",
    fetchImpl,
  });

  const server = new McpServer({ name: "harvest-rest", version: PACKAGE_VERSION });
  registerHarvestRestTools(server, harvestClient);

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcpClient = new Client({ name: "test-client", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)]);
  return { mcpClient, server };
}

function recordingFetch(recorded: Array<{ url: string; bodyJson: unknown }>): typeof fetch {
  return async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const bodyText = typeof init?.body === "string" ? init.body : undefined;
    recorded.push({
      url,
      bodyJson: bodyText === undefined ? undefined : JSON.parse(bodyText),
    });
    return new Response(JSON.stringify({ id: 99, notes: VERBATIM_PAYMENT_NOTES, event_type: "send" }), {
      status: 201,
      headers: { "Content-Type": "application/json" },
    });
  };
}

describe("harvest-rest MCP server", () => {
  it("advertises P0 tools including a plain object schema for create_invoice_payment", async () => {
    const { mcpClient, server } = await connectHarvestRest(recordingFetch([]));
    try {
      const listed = await mcpClient.listTools();
      const names = listed.tools.map((tool) => tool.name).sort();
      assert.deepEqual(names, [...REST_TOOL_NAMES].sort());

      const paymentTool = listed.tools.find((tool) => tool.name === "create_invoice_payment");
      assert.equal(paymentTool?.inputSchema?.type, "object");
      assert.ok(paymentTool?.inputSchema?.properties && "amount" in paymentTool.inputSchema.properties);
      assert.ok(paymentTool?.inputSchema?.properties && "invoice_id" in paymentTool.inputSchema.properties);

      const uploadTool = listed.tools.find((tool) => tool.name === "upload_expense_receipt");
      assert.equal(uploadTool?.inputSchema?.type, "object");
      assert.ok(uploadTool?.inputSchema?.properties && "expense_id" in uploadTool.inputSchema.properties);
      assert.ok(uploadTool?.inputSchema?.properties && "file_path" in uploadTool.inputSchema.properties);
      assert.ok(uploadTool?.inputSchema?.properties && "url" in uploadTool.inputSchema.properties);
      assert.ok(uploadTool?.inputSchema?.properties && "filename" in uploadTool.inputSchema.properties);
      assert.ok(uploadTool?.inputSchema?.properties && "content_type" in uploadTool.inputSchema.properties);

      const deleteReceiptTool = listed.tools.find((tool) => tool.name === "delete_expense_receipt");
      assert.ok(deleteReceiptTool?.inputSchema?.properties && "confirm" in deleteReceiptTool.inputSchema.properties);

      const getUserTool = listed.tools.find((tool) => tool.name === "get_user");
      assert.equal(getUserTool?.inputSchema?.type, "object");
      assert.ok(getUserTool?.inputSchema?.properties && "user_id" in getUserTool.inputSchema.properties);

      const updateUserTool = listed.tools.find((tool) => tool.name === "update_user");
      assert.equal(updateUserTool?.inputSchema?.type, "object");
      assert.ok(updateUserTool?.inputSchema?.properties && "user_id" in updateUserTool.inputSchema.properties);
      assert.ok(updateUserTool?.inputSchema?.properties && "first_name" in updateUserTool.inputSchema.properties);
      assert.ok(updateUserTool?.inputSchema?.properties && "last_name" in updateUserTool.inputSchema.properties);
      assert.ok(updateUserTool?.inputSchema?.properties && "email" in updateUserTool.inputSchema.properties);
      assert.equal(
        updateUserTool?.inputSchema?.properties && "access_roles" in updateUserTool.inputSchema.properties,
        false,
      );
      assert.equal(
        updateUserTool?.inputSchema?.properties && "default_hourly_rate" in updateUserTool.inputSchema.properties,
        false,
      );
    } finally {
      await mcpClient.close();
      await server.close();
    }
  });

  it("blocks create_invoice_message send when DANGEROUS_SEND is unset", async () => {
    const { mcpClient, server } = await connectHarvestRest(recordingFetch([]));
    try {
      const blockedSend = await mcpClient.callTool({
        name: "create_invoice_message",
        arguments: { invoice_id: 10, event_type: "send" },
      });
      assert.equal(blockedSend.isError, true);
      const blockedText = JSON.stringify(blockedSend.content);
      assert.match(blockedText, /DANGEROUS_SEND/);
    } finally {
      await mcpClient.close();
      await server.close();
    }
  });

  it("blocks create_estimate_message send when DANGEROUS_SEND is unset", async () => {
    const { mcpClient, server } = await connectHarvestRest(recordingFetch([]));
    try {
      const blockedSend = await mcpClient.callTool({
        name: "create_estimate_message",
        arguments: { estimate_id: 10, event_type: "send" },
      });
      assert.equal(blockedSend.isError, true);
      const blockedText = JSON.stringify(blockedSend.content);
      assert.match(blockedText, /DANGEROUS_SEND/);
    } finally {
      await mcpClient.close();
      await server.close();
    }
  });

  it("rejects delete_expense_receipt without confirm=true", async () => {
    const { mcpClient, server } = await connectHarvestRest(recordingFetch([]));
    try {
      const blocked = await mcpClient.callTool({
        name: "delete_expense_receipt",
        arguments: { expense_id: 10 },
      });
      assert.equal(blocked.isError, true);
    } finally {
      await mcpClient.close();
      await server.close();
    }
  });

  it("rejects upload_expense_receipt when both file_path and url are set", async () => {
    const recorded: Array<{ url: string; bodyJson: unknown }> = [];
    const { mcpClient, server } = await connectHarvestRest(recordingFetch(recorded));
    try {
      const blocked = await mcpClient.callTool({
        name: "upload_expense_receipt",
        arguments: {
          expense_id: 10,
          file_path: "/tmp/a.jpg",
          url: "https://example.com/a.jpg",
        },
      });
      assert.equal(blocked.isError, true);
      assert.equal(recorded.length, 0);
    } finally {
      await mcpClient.close();
      await server.close();
    }
  });

  it("rejects update_user with no updatable fields", async () => {
    const recorded: Array<{ url: string; bodyJson: unknown }> = [];
    const { mcpClient, server } = await connectHarvestRest(recordingFetch(recorded));
    try {
      const blocked = await mcpClient.callTool({
        name: "update_user",
        arguments: { user_id: 3230547 },
      });
      assert.equal(blocked.isError, true);
      assert.match(JSON.stringify(blocked.content), /at least one field to update/);
      assert.equal(recorded.length, 0);
    } finally {
      await mcpClient.close();
      await server.close();
    }
  });

  it("rejects update_user with a bad email before calling Harvest", async () => {
    const recorded: Array<{ url: string; bodyJson: unknown }> = [];
    const { mcpClient, server } = await connectHarvestRest(recordingFetch(recorded));
    try {
      const blocked = await mcpClient.callTool({
        name: "update_user",
        arguments: { user_id: 3230547, email: "not-an-email" },
      });
      assert.equal(blocked.isError, true);
      assert.equal(recorded.length, 0);
    } finally {
      await mcpClient.close();
      await server.close();
    }
  });

  it("creates a payment without rewriting notes", async () => {
    const recorded: Array<{ url: string; bodyJson: unknown }> = [];
    const { mcpClient, server } = await connectHarvestRest(recordingFetch(recorded));
    try {
      const payment = await mcpClient.callTool({
        name: "create_invoice_payment",
        arguments: { invoice_id: 10, amount: 1.5, notes: VERBATIM_PAYMENT_NOTES },
      });
      assert.equal(payment.isError, undefined);

      const paymentRequest = recorded.find((item) => item.url.endsWith("/payments"));
      assert.equal((paymentRequest?.bodyJson as { notes: string }).notes, VERBATIM_PAYMENT_NOTES);
      assert.equal((paymentRequest?.bodyJson as { send_thank_you: boolean }).send_thank_you, false);
    } finally {
      await mcpClient.close();
      await server.close();
    }
  });
});
