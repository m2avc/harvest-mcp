import assert from "node:assert/strict";
import dns from "node:dns";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { gzipSync } from "node:zlib";

import {
  deleteExpenseReceipt,
  deleteExpenseReceiptInputSchema,
  filenameFromContentDisposition,
  MAX_RECEIPT_BYTES,
  pickReceiptMetadata,
  pinnedHttpFetch,
  sanitizeReceiptFilename,
  sniffReceiptContentType,
  uploadExpenseReceipt,
  uploadExpenseReceiptInputSchema,
} from "../src/tools/expense-receipts.js";
import { createMockClient } from "./helpers.js";

const publicLookup = async (): Promise<string[]> => ["203.0.113.10"];

const JPEG = Uint8Array.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00,
]);
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const GIF = Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00]);
const PDF = new TextEncoder().encode("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n");

function ftypBox(major: string, compatible: string[]): Uint8Array {
  const brands = [major, ...compatible];
  const size = 16 + compatible.length * 4;
  const bytes = new Uint8Array(size);
  bytes[0] = (size >> 24) & 0xff;
  bytes[1] = (size >> 16) & 0xff;
  bytes[2] = (size >> 8) & 0xff;
  bytes[3] = size & 0xff;
  bytes.set(new TextEncoder().encode("ftyp"), 4);
  bytes.set(new TextEncoder().encode(major), 8);
  let offset = 16;
  for (const brand of compatible) {
    bytes.set(new TextEncoder().encode(brand.padEnd(4, " ").slice(0, 4)), offset);
    offset += 4;
  }
  return bytes;
}

const HEIC = ftypBox("heic", ["mif1", "heic"]);
const AVIF = ftypBox("avif", ["avif", "mif1", "miaf"]);
const ZIP = Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);

const RECEIPT_RESPONSE = {
  id: 15296442,
  receipt: {
    url: "https://harvest.example/expenses/15296442/receipt",
    file_name: "dinner.jpg",
    file_size: JPEG.byteLength,
    content_type: "image/jpeg",
  },
};

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") {
    return input;
  }
  if (input instanceof URL) {
    return input.toString();
  }
  return input.url;
}

describe("receipt magic-byte sniff", () => {
  it("detects jpeg, png, gif, heic, and pdf from bytes not extensions", () => {
    assert.equal(sniffReceiptContentType(JPEG), "image/jpeg");
    assert.equal(sniffReceiptContentType(PNG), "image/png");
    assert.equal(sniffReceiptContentType(GIF), "image/gif");
    assert.equal(
      sniffReceiptContentType(Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x37, 0x61, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00])),
      "image/gif",
    );
    assert.equal(sniffReceiptContentType(HEIC), "image/heic");
    assert.equal(sniffReceiptContentType(PDF), "application/pdf");
  });

  it("rejects zip, html, avif, and truncated files", () => {
    assert.equal(sniffReceiptContentType(ZIP), undefined);
    assert.equal(sniffReceiptContentType(new TextEncoder().encode("<!DOCTYPE html>")), undefined);
    assert.equal(sniffReceiptContentType(AVIF), undefined);
    assert.equal(sniffReceiptContentType(JPEG.slice(0, 8)), undefined);
  });

  it("accepts PDF after a UTF-8 BOM", () => {
    const bomPdf = Uint8Array.from([0xef, 0xbb, 0xbf, ...PDF]);
    assert.equal(sniffReceiptContentType(bomPdf), "application/pdf");
  });
});

describe("upload_expense_receipt schema", () => {
  it("requires exactly one of file_path or url", () => {
    assert.equal(uploadExpenseReceiptInputSchema.safeParse({ expense_id: 1 }).success, false);
    assert.equal(
      uploadExpenseReceiptInputSchema.safeParse({ expense_id: 1, file_path: "/tmp/a.jpg", url: "https://example.com/a.jpg" })
        .success,
      false,
    );
    assert.equal(
      uploadExpenseReceiptInputSchema.safeParse({ expense_id: 1, file_path: "/tmp/a.jpg" }).success,
      true,
    );
    assert.equal(
      uploadExpenseReceiptInputSchema.safeParse({ expense_id: 1, url: "https://example.com/a.jpg" }).success,
      true,
    );
  });

  it("rejects content_type values outside the allow list", () => {
    assert.equal(
      uploadExpenseReceiptInputSchema.safeParse({
        expense_id: 1,
        file_path: "/tmp/a.jpg",
        content_type: "application/zip",
      }).success,
      false,
    );
    assert.equal(
      uploadExpenseReceiptInputSchema.safeParse({
        expense_id: 1,
        file_path: "/tmp/a.jpg",
        content_type: "image/jpeg",
      }).success,
      true,
    );
  });
});

describe("upload_expense_receipt", () => {
  it("PATCHes multipart/form-data with sniffed JPEG and returns receipt metadata", async () => {
    const { client, requests } = createMockClient({ responseBody: RECEIPT_RESPONSE });
    const result = await uploadExpenseReceipt(
      client,
      uploadExpenseReceiptInputSchema.parse({
        expense_id: 15296442,
        file_path: "/tmp/scan.pdf",
        filename: "dinner.jpg",
      }),
      { readLocalFile: async () => JPEG },
    );

    assert.deepEqual(result, { expense_id: 15296442, receipt: RECEIPT_RESPONSE.receipt });
    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.method, "PATCH");
    assert.equal(requests[0]?.url, "https://api.harvestapp.com/v2/expenses/15296442");
    assert.equal(requests[0]?.headers["content-type"], undefined);
    assert.equal(requests[0]?.headers.authorization, "Bearer test-token");
    assert.equal(requests[0]?.bodyJson, undefined);
    const receipt = requests[0]?.formData?.get("receipt");
    assert.ok(receipt instanceof Blob);
    assert.equal(receipt.type, "image/jpeg");
    assert.equal(receipt instanceof File ? receipt.name : undefined, "dinner.jpg");
  });

  it("does not trust a .pdf extension when the bytes are PNG", async () => {
    const { client, requests } = createMockClient({
      responseBody: {
        id: 1,
        receipt: { url: "https://harvest.example/r", file_name: "receipt.png", file_size: PNG.byteLength, content_type: "image/png" },
      },
    });
    await uploadExpenseReceipt(client, uploadExpenseReceiptInputSchema.parse({ expense_id: 1, file_path: "invoice.pdf" }), {
      readLocalFile: async () => PNG,
    });
    const receipt = requests[0]?.formData?.get("receipt");
    assert.ok(receipt instanceof Blob);
    assert.equal(receipt.type, "image/png");
  });

  it("rejects a declared content_type that does not match sniffed bytes", async () => {
    const { client, requests } = createMockClient({ responseBody: RECEIPT_RESPONSE });
    await assert.rejects(
      () =>
        uploadExpenseReceipt(
          client,
          uploadExpenseReceiptInputSchema.parse({
            expense_id: 1,
            file_path: "/tmp/a.jpg",
            content_type: "application/pdf",
          }),
          { readLocalFile: async () => JPEG },
        ),
      /does not match sniffed type image\/jpeg/,
    );
    assert.equal(requests.length, 0);
  });

  it("rejects disallowed magic bytes even when the name ends in .pdf", async () => {
    const { client, requests } = createMockClient({ responseBody: RECEIPT_RESPONSE });
    await assert.rejects(
      () =>
        uploadExpenseReceipt(client, uploadExpenseReceiptInputSchema.parse({ expense_id: 1, file_path: "malware.pdf" }), {
          readLocalFile: async () => ZIP,
        }),
      /JPEG, PNG, GIF, HEIC, or PDF/,
    );
    assert.equal(requests.length, 0);
  });

  it("rejects receipts over 8 MB", async () => {
    const { client, requests } = createMockClient({ responseBody: RECEIPT_RESPONSE });
    await assert.rejects(
      () =>
        uploadExpenseReceipt(client, uploadExpenseReceiptInputSchema.parse({ expense_id: 1, file_path: "/tmp/big.jpg" }), {
          readLocalFile: async () => {
            const bytes = new Uint8Array(MAX_RECEIPT_BYTES + 1);
            bytes.set(JPEG, 0);
            return bytes;
          },
        }),
      /8 MB/,
    );
    assert.equal(requests.length, 0);
  });

  it("fetches an http(s) URL, follows redirects, and never forwards Harvest auth", async () => {
    const { client, requests } = createMockClient({ responseBody: RECEIPT_RESPONSE });
    const urlHops: Array<{ url: string; headers: Record<string, string>; redirect: RequestInit["redirect"] }> = [];

    const fetchUrl: typeof fetch = async (input, init) => {
      const url = requestUrl(input);
      urlHops.push({
        url,
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
        redirect: init?.redirect,
      });
      if (url === "https://sharepoint.example/guest/download") {
        return new Response(null, { status: 302, headers: { Location: "https://cdn.example/receipt.jpg?sig=secret" } });
      }
      if (url.startsWith("https://cdn.example/receipt.jpg")) {
        return new Response(JPEG, {
          status: 200,
          headers: { "Content-Type": "image/jpeg", "Content-Disposition": 'attachment; filename="onedrive.jpg"' },
        });
      }
      throw new Error(`unexpected URL ${url}`);
    };

    const result = await uploadExpenseReceipt(
      client,
      uploadExpenseReceiptInputSchema.parse({ expense_id: 15296442, url: "https://sharepoint.example/guest/download" }),
      { fetchUrl, lookupIps: publicLookup },
    );

    assert.equal(result.receipt.file_name, "dinner.jpg");
    assert.equal(urlHops.length, 2);
    assert.equal(urlHops[0]?.redirect, "manual");
    assert.equal(urlHops[0]?.url, "https://sharepoint.example/guest/download");
    assert.equal(urlHops[1]?.url, "https://cdn.example/receipt.jpg?sig=secret");
    for (const hop of urlHops) {
      assert.equal(hop.headers.authorization, undefined);
      assert.equal(hop.headers["harvest-account-id"], undefined);
    }
    assert.equal(requests[0]?.headers.authorization, "Bearer test-token");
    const receipt = requests[0]?.formData?.get("receipt");
    assert.equal(receipt instanceof File ? receipt.name : undefined, "onedrive.jpg");
  });

  it("rejects non-http(s) URLs without fetching", async () => {
    const { client, requests } = createMockClient({ responseBody: RECEIPT_RESPONSE });
    let fetched = false;
    await assert.rejects(
      () =>
        uploadExpenseReceipt(client, uploadExpenseReceiptInputSchema.parse({ expense_id: 1, url: "file:///etc/passwd" }), {
          fetchUrl: async () => {
            fetched = true;
            return new Response(JPEG);
          },
        }),
      /http or https/,
    );
    assert.equal(fetched, false);
    assert.equal(requests.length, 0);
  });

  it("rejects a URL whose Content-Length exceeds 8 MB before reading the body", async () => {
    const { client, requests } = createMockClient({ responseBody: RECEIPT_RESPONSE });
    await assert.rejects(
      () =>
        uploadExpenseReceipt(client, uploadExpenseReceiptInputSchema.parse({ expense_id: 1, url: "https://cdn.example/huge.jpg" }), {
          fetchUrl: async () =>
            new Response(null, { status: 200, headers: { "Content-Length": String(MAX_RECEIPT_BYTES + 1) } }),
          lookupIps: publicLookup,
        }),
      /8 MB/,
    );
    assert.equal(requests.length, 0);
  });

  it("rejects a redirect to a loopback address without fetching that hop", async () => {
    const { client, requests } = createMockClient({ responseBody: RECEIPT_RESPONSE });
    const fetched: string[] = [];
    const fetchUrl: typeof fetch = async (input) => {
      const url = requestUrl(input);
      fetched.push(url);
      if (url === "https://cdn.example/go") {
        return new Response(null, { status: 302, headers: { Location: "http://127.0.0.1/secret.pdf" } });
      }
      throw new Error(`unexpected URL ${url}`);
    };
    await assert.rejects(
      () =>
        uploadExpenseReceipt(
          client,
          uploadExpenseReceiptInputSchema.parse({ expense_id: 1, url: "https://cdn.example/go" }),
          { fetchUrl, lookupIps: publicLookup },
        ),
      /not allowed/,
    );
    assert.deepEqual(fetched, ["https://cdn.example/go"]);
    assert.equal(requests.length, 0);
  });

  it("rejects a hostname that mocked lookup resolves to a private address without fetching", async () => {
    const { client, requests } = createMockClient({ responseBody: RECEIPT_RESPONSE });
    let fetched = false;
    await assert.rejects(
      () =>
        uploadExpenseReceipt(
          client,
          uploadExpenseReceiptInputSchema.parse({ expense_id: 1, url: "https://intranet.example/receipt.jpg" }),
          {
            fetchUrl: async () => {
              fetched = true;
              return new Response(JPEG);
            },
            lookupIps: async () => ["10.0.0.5"],
          },
        ),
      /not allowed/,
    );
    assert.equal(fetched, false);
    assert.equal(requests.length, 0);
  });

  it("does not connect to a private IP when DNS rebinds after a public validation lookup", async () => {
    const { client, requests } = createMockClient({ responseBody: RECEIPT_RESPONSE });
    let hits = 0;
    const server = http.createServer((_req, res) => {
      hits += 1;
      res.writeHead(200, { "Content-Type": "image/jpeg" });
      res.end(Buffer.from(JPEG));
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const { port } = server.address() as AddressInfo;
    const originalLookup = dns.lookup;
    let lookups = 0;
    dns.lookup = ((hostname, options, callback) => {
      const cb = typeof options === "function" ? options : callback;
      const opts =
        typeof options === "object" && options !== null ? (options as { all?: boolean }) : {};
      lookups += 1;
      const address = lookups === 1 ? "203.0.113.10" : "127.0.0.1";
      if (typeof cb !== "function") {
        return;
      }
      if (opts.all === true) {
        (cb as (error: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void)(null, [
          { address, family: 4 },
        ]);
        return;
      }
      (cb as (error: NodeJS.ErrnoException | null, address: string, family: number) => void)(null, address, 4);
    }) as typeof dns.lookup;
    try {
      await assert.rejects(
        () =>
          uploadExpenseReceipt(
            client,
            uploadExpenseReceiptInputSchema.parse({
              expense_id: 1,
              url: `http://rebinder.example:${port}/receipt.jpg`,
            }),
            { timeoutMs: 250 },
          ),
        /timed out|EHOSTUNREACH|ENETUNREACH|ECONNREFUSED|ETIMEDOUT/,
      );
      assert.equal(hits, 0);
      assert.equal(requests.length, 0);
    } finally {
      dns.lookup = originalLookup;
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
    }
  });

  it("times out a hung DNS lookup using the same deadline as fetch", async () => {
    const { client, requests } = createMockClient({ responseBody: RECEIPT_RESPONSE });
    let fetched = false;
    const started = Date.now();
    await assert.rejects(
      () =>
        uploadExpenseReceipt(
          client,
          uploadExpenseReceiptInputSchema.parse({ expense_id: 1, url: "https://slow-dns.example/receipt.jpg" }),
          {
            timeoutMs: 80,
            fetchUrl: async () => {
              fetched = true;
              return new Response(JPEG);
            },
            lookupIps: async () => new Promise(() => undefined),
          },
        ),
      /timed out/,
    );
    assert.ok(Date.now() - started < 1000, `hung lookup waited ${Date.now() - started}ms`);
    assert.equal(fetched, false);
    assert.equal(requests.length, 0);
  });

  it("rejects a 204 receipt URL without crashing the process", async () => {
    const { client, requests } = createMockClient({ responseBody: RECEIPT_RESPONSE });
    const server = http.createServer((_req, res) => {
      res.writeHead(204);
      res.end();
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const { port } = server.address() as AddressInfo;
    try {
      await assert.rejects(
        () =>
          uploadExpenseReceipt(
            client,
            uploadExpenseReceiptInputSchema.parse({
              expense_id: 1,
              url: `http://cdn.example:${port}/empty`,
            }),
            {
              lookupIps: publicLookup,
              fetchUrl: (input, init) => pinnedHttpFetch(new URL(requestUrl(input)), ["127.0.0.1"], init ?? {}),
            },
          ),
        /JPEG, PNG, GIF, HEIC, or PDF|HTTP 204/,
      );
      assert.equal(requests.length, 0);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
    }
  });

  it("rejects when the socket closes before any HTTP response", async () => {
    const { client, requests } = createMockClient({ responseBody: RECEIPT_RESPONSE });
    const server = http.createServer();
    server.on("connection", (socket) => {
      socket.destroy();
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const { port } = server.address() as AddressInfo;
    try {
      await assert.rejects(
        () =>
          uploadExpenseReceipt(
            client,
            uploadExpenseReceiptInputSchema.parse({
              expense_id: 1,
              url: `http://cdn.example:${port}/drop`,
            }),
            {
              lookupIps: publicLookup,
              timeoutMs: 500,
              fetchUrl: (input, init) => pinnedHttpFetch(new URL(requestUrl(input)), ["127.0.0.1"], init ?? {}),
            },
          ),
        /closed before a response|ECONNRESET|socket hang up/,
      );
      assert.equal(requests.length, 0);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
    }
  });

  it("decodes a gzip-encoded PNG before sniffing and the 8 MB cap", async () => {
    const { client, requests } = createMockClient({ responseBody: RECEIPT_RESPONSE });
    const compressed = gzipSync(PNG);
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Encoding": "gzip" });
      res.end(compressed);
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const { port } = server.address() as AddressInfo;
    try {
      const result = await uploadExpenseReceipt(
        client,
        uploadExpenseReceiptInputSchema.parse({
          expense_id: 15296442,
          url: `http://cdn.example:${port}/receipt.png`,
        }),
        {
          lookupIps: publicLookup,
          fetchUrl: (input, init) => pinnedHttpFetch(new URL(requestUrl(input)), ["127.0.0.1"], init ?? {}),
        },
      );
      assert.equal(result.expense_id, 15296442);
      const receipt = requests[0]?.formData?.get("receipt");
      assert.ok(receipt instanceof Blob);
      assert.equal(receipt.type, "image/png");
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
    }
  });

  it("rejects a truncated gzip body without hanging", { timeout: 2000 }, async () => {
    const { client, requests } = createMockClient({ responseBody: RECEIPT_RESPONSE });
    const compressed = gzipSync(Buffer.concat([PNG, Buffer.alloc(16 * 1024)]));
    const truncated = compressed.subarray(0, Math.max(8, Math.floor(compressed.length / 2)));
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Encoding": "gzip" });
      res.end(truncated);
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const { port } = server.address() as AddressInfo;
    const started = Date.now();
    try {
      await assert.rejects(
        () =>
          uploadExpenseReceipt(
            client,
            uploadExpenseReceiptInputSchema.parse({
              expense_id: 1,
              url: `http://cdn.example:${port}/trunc.png`,
            }),
            {
              lookupIps: publicLookup,
              timeoutMs: 1500,
              fetchUrl: (input, init) => pinnedHttpFetch(new URL(requestUrl(input)), ["127.0.0.1"], init ?? {}),
            },
          ),
        (error) => error instanceof Error,
      );
      assert.ok(Date.now() - started < 1500, `truncated gzip waited ${Date.now() - started}ms`);
      assert.equal(requests.length, 0);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
    }
  });

  it("rejects when the socket is destroyed mid gzip body", { timeout: 2000 }, async () => {
    const { client, requests } = createMockClient({ responseBody: RECEIPT_RESPONSE });
    const compressed = gzipSync(Buffer.concat([PNG, Buffer.alloc(32 * 1024)]));
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Encoding": "gzip" });
      res.write(compressed.subarray(0, 24));
      setImmediate(() => {
        res.destroy();
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const { port } = server.address() as AddressInfo;
    const started = Date.now();
    try {
      await assert.rejects(
        () =>
          uploadExpenseReceipt(
            client,
            uploadExpenseReceiptInputSchema.parse({
              expense_id: 1,
              url: `http://cdn.example:${port}/cut.png`,
            }),
            {
              lookupIps: publicLookup,
              timeoutMs: 1500,
              fetchUrl: (input, init) => pinnedHttpFetch(new URL(requestUrl(input)), ["127.0.0.1"], init ?? {}),
            },
          ),
        /unexpected end|Z_BUF_ERROR|ECONNRESET|aborted|premature|socket hang up|closed/i,
      );
      assert.ok(Date.now() - started < 1500, `mid-body destroy waited ${Date.now() - started}ms`);
      assert.equal(requests.length, 0);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
    }
  });

  it("destroys the HTTP response when a gzip body exceeds the 8 MB decoded cap", { timeout: 5000 }, async () => {
    const { client, requests } = createMockClient({ responseBody: RECEIPT_RESPONSE });
    const payload = Buffer.alloc(MAX_RECEIPT_BYTES + 64);
    payload.set(PNG, 0);
    const compressed = gzipSync(payload);
    const connections: Socket[] = [];
    let resolveSocketClosed: (() => void) | undefined;
    const socketClosed = new Promise<void>((resolve) => {
      resolveSocketClosed = resolve;
    });
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Encoding": "gzip" });
      res.write(compressed);
    });
    server.on("connection", (socket) => {
      connections.push(socket);
      socket.on("close", () => resolveSocketClosed?.());
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const { port } = server.address() as AddressInfo;
    try {
      await assert.rejects(
        () =>
          uploadExpenseReceipt(
            client,
            uploadExpenseReceiptInputSchema.parse({
              expense_id: 1,
              url: `http://cdn.example:${port}/huge.png`,
            }),
            {
              lookupIps: publicLookup,
              fetchUrl: (input, init) => pinnedHttpFetch(new URL(requestUrl(input)), ["127.0.0.1"], init ?? {}),
            },
          ),
        /8 MB/,
      );
      await Promise.race([
        socketClosed,
        new Promise<never>((_, reject) => {
          setTimeout(() => reject(new Error("socket did not close after cap cancel")), 2000);
        }),
      ]);
      assert.equal(requests.length, 0);
    } finally {
      for (const socket of connections) {
        socket.destroy();
      }
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
    }
  });

  it("reads a real local JPEG from disk (no Harvest HTTP)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "harvest-receipt-"));
    const path = join(dir, "scan.jpg");
    try {
      await writeFile(path, JPEG);
      const { client, requests } = createMockClient({ responseBody: RECEIPT_RESPONSE });
      await uploadExpenseReceipt(client, uploadExpenseReceiptInputSchema.parse({ expense_id: 15296442, file_path: path }));
      const receipt = requests[0]?.formData?.get("receipt");
      assert.ok(receipt instanceof Blob);
      assert.equal(receipt.type, "image/jpeg");
      assert.equal(receipt instanceof File ? receipt.name : undefined, "scan.jpg");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("delete_expense_receipt", () => {
  it("requires confirm=true", () => {
    assert.equal(deleteExpenseReceiptInputSchema.safeParse({ expense_id: 1 }).success, false);
    assert.equal(deleteExpenseReceiptInputSchema.safeParse({ expense_id: 1, confirm: false }).success, false);
    assert.equal(deleteExpenseReceiptInputSchema.safeParse({ expense_id: 1, confirm: true }).success, true);
  });

  it("PATCHes JSON delete_receipt=true and returns null receipt metadata", async () => {
    const { client, requests } = createMockClient({
      responseBody: { id: 15296442, receipt: null },
    });
    const result = await deleteExpenseReceipt(client, 15296442);
    assert.deepEqual(result, { expense_id: 15296442, receipt: null });
    assert.equal(requests[0]?.method, "PATCH");
    assert.equal(requests[0]?.url, "https://api.harvestapp.com/v2/expenses/15296442");
    assert.equal(requests[0]?.headers["content-type"], "application/json");
    assert.deepEqual(requests[0]?.bodyJson, { delete_receipt: true });
  });
});

describe("receipt metadata helpers", () => {
  it("picks url, file_name, file_size, content_type and ignores extras", () => {
    assert.deepEqual(
      pickReceiptMetadata({
        id: 9,
        receipt: {
          url: "https://example/r",
          file_name: "a.png",
          file_size: 12,
          content_type: "image/png",
          extra: true,
        },
      }),
      { url: "https://example/r", file_name: "a.png", file_size: 12, content_type: "image/png" },
    );
    assert.equal(pickReceiptMetadata({ id: 9, receipt: null }), null);
  });

  it("sanitizes filenames and parses Content-Disposition", () => {
    assert.equal(sanitizeReceiptFilename("../../etc/passwd.png", "image/png"), "passwd.png");
    assert.equal(sanitizeReceiptFilename(undefined, "application/pdf"), "receipt.pdf");
    assert.equal(filenameFromContentDisposition('attachment; filename="onedrive.jpg"'), "onedrive.jpg");
    assert.equal(filenameFromContentDisposition('attachment; filename="a\\"b.pdf"'), 'a"b.pdf');
    assert.equal(
      filenameFromContentDisposition("attachment; filename*=UTF-8''caf%C3%A9.pdf"),
      "café.pdf",
    );
  });

  it("parses an unclosed quoted filename of 40 backslashes without exponential backtracking", { timeout: 2000 }, () => {
    const header = `attachment; filename="${"\\".repeat(40)}`;
    const started = Date.now();
    filenameFromContentDisposition(header);
    assert.ok(Date.now() - started < 100, `Content-Disposition parse took ${Date.now() - started}ms`);
  });
});
