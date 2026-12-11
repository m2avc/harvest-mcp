import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import dns from "node:dns";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net, { type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import tls from "node:tls";
import { gzipSync } from "node:zlib";

import {
  assertAllowedReceiptPort,
  deleteExpenseReceipt,
  deleteExpenseReceiptInputSchema,
  filenameFromContentDisposition,
  isForbiddenReceiptPort,
  MAX_RECEIPT_BYTES,
  pickReceiptMetadata,
  pinnedHttpFetch,
  sanitizeReceiptFilename,
  selectReceiptProxy,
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

const noProxyEnv: NodeJS.ProcessEnv = {};

function pinnedLoopbackFetch(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
  return pinnedHttpFetch(new URL(requestUrl(input)), ["127.0.0.1"], init ?? {}, noProxyEnv);
}

function parseConnectDestination(args: unknown[]): { host: string | undefined; port: number | undefined } {
  const first = args[0];
  if (typeof first === "number") {
    const second = args[1];
    return { port: first, host: typeof second === "string" ? second : "localhost" };
  }
  if (typeof first === "object" && first !== null) {
    const opts = first as { host?: string; hostname?: string; port?: number; path?: string };
    if (typeof opts.path === "string" && opts.path.length > 0 && opts.port === undefined) {
      return { host: opts.path, port: undefined };
    }
    const port = typeof opts.port === "number" ? opts.port : Number(opts.port);
    return { host: opts.host ?? opts.hostname, port: Number.isFinite(port) ? port : undefined };
  }
  return { host: undefined, port: undefined };
}

function isLoopbackConnectHost(host: string | undefined): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
}

async function withInterceptedTcpConnect<T>(
  run: (attempts: Array<{ host: string | undefined; port: number | undefined }>) => Promise<T>,
  options?: { allowLoopback?: boolean },
): Promise<T> {
  const originalConnect = net.Socket.prototype.connect;
  const attempts: Array<{ host: string | undefined; port: number | undefined }> = [];
  net.Socket.prototype.connect = function connectForTest(
    this: Socket,
    ...args: unknown[]
  ): Socket {
    const connectArgs = args.length === 1 && Array.isArray(args[0]) ? args[0] : args;
    const dest = parseConnectDestination(connectArgs);
    if (options?.allowLoopback === true && isLoopbackConnectHost(dest.host)) {
      return originalConnect.apply(this, args as never);
    }
    const first = connectArgs[0];
    const lookup =
      typeof first === "object" && first !== null
        ? (first as { lookup?: typeof dns.lookup }).lookup
        : undefined;
    const refuse = (host: string | undefined, port: number | undefined): void => {
      attempts.push({ host, port });
      const err = Object.assign(new Error(`connect ECONNREFUSED ${host}:${port}`), {
        code: "ECONNREFUSED",
      });
      process.nextTick(() => {
        this.destroy(err);
      });
    };
    if (typeof lookup === "function") {
      lookup(dest.host ?? "", { all: true, verbatim: true }, (error, result) => {
        if (error) {
          process.nextTick(() => {
            this.destroy(error);
          });
          return;
        }
        const addresses = result as dns.LookupAddress[];
        refuse(addresses[0]?.address, dest.port);
      });
      return this;
    }
    refuse(dest.host, dest.port);
    return this;
  } as typeof net.Socket.prototype.connect;
  try {
    return await run(attempts);
  } finally {
    net.Socket.prototype.connect = originalConnect;
  }
}

async function mintSelfSignedCert(commonName: string): Promise<{ cert: string; key: string }> {
  const dir = await mkdtemp(join(tmpdir(), "receipt-tls-"));
  const keyPath = join(dir, "key.pem");
  const certPath = join(dir, "cert.pem");
  try {
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-keyout",
        keyPath,
        "-out",
        certPath,
        "-days",
        "1",
        "-nodes",
        "-subj",
        `/CN=${commonName}`,
        "-addext",
        `subjectAltName=DNS:${commonName}`,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    return {
      cert: await readFile(certPath, "utf8"),
      key: await readFile(keyPath, "utf8"),
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function parseOriginHttpHead(buf: Buffer): { url: string | undefined; host: string | undefined } | undefined {
  const headerEnd = buf.indexOf("\r\n\r\n");
  if (headerEnd === -1) {
    return undefined;
  }
  const lines = buf.subarray(0, headerEnd).toString("utf8").split("\r\n");
  const requestLine = lines[0] ?? "";
  return {
    url: requestLine.split(" ")[1],
    host: lines.find((line) => line.toLowerCase().startsWith("host:"))?.slice(5).trim(),
  };
}

function writeJpegReceipt(socket: { write: (chunk: string | Buffer) => unknown; end: () => void }): void {
  const body = Buffer.from(JPEG);
  socket.write(`HTTP/1.1 200 OK\r\nContent-Type: image/jpeg\r\nContent-Length: ${body.byteLength}\r\n\r\n`);
  socket.write(body);
  socket.end();
}

async function closeHttpServer(server: http.Server): Promise<void> {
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

  it("pins the first validated address without dialing it or looking up again", async () => {
    const { client, requests } = createMockClient({ responseBody: RECEIPT_RESPONSE });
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
      await withInterceptedTcpConnect(async (attempts) => {
        await assert.rejects(
          () =>
            uploadExpenseReceipt(
              client,
              uploadExpenseReceiptInputSchema.parse({
                expense_id: 1,
                url: "http://rebinder.example/receipt.jpg",
              }),
              { timeoutMs: 250, proxyEnv: noProxyEnv },
            ),
          /ECONNREFUSED/,
        );
        assert.equal(lookups, 1);
        assert.equal(attempts.length, 1);
        assert.equal(attempts[0]?.host, "203.0.113.10");
        assert.equal(attempts[0]?.port, 80);
        assert.equal(
          attempts.some((attempt) => attempt.host === "127.0.0.1"),
          false,
        );
      });
      assert.equal(requests.length, 0);
    } finally {
      dns.lookup = originalLookup;
    }
  });

  it("reports a timeout when the body stalls after headers, not aborted", async () => {
    const { client, requests } = createMockClient({ responseBody: RECEIPT_RESPONSE });
    let sawBodyChunk = false;
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "image/jpeg" });
      res.write(Buffer.from(JPEG.slice(0, 8)));
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const { port } = server.address() as AddressInfo;
    const fetchUrl: typeof fetch = async (input, init) => {
      const response = await pinnedLoopbackFetch(input, init);
      if (response.body === null) {
        return response;
      }
      const reader = response.body.getReader();
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
            return;
          }
          sawBodyChunk = true;
          controller.enqueue(value);
        },
      });
      return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers });
    };
    try {
      await assert.rejects(
        () =>
          uploadExpenseReceipt(
            client,
            uploadExpenseReceiptInputSchema.parse({
              expense_id: 1,
              url: `http://cdn.example:${port}/stall.jpg`,
            }),
            {
              lookupIps: publicLookup,
              timeoutMs: 80,
              proxyEnv: noProxyEnv,
              fetchUrl,
            },
          ),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /timed out after 80ms/);
          assert.equal(/aborted/i.test(error.message), false);
          return true;
        },
      );
      assert.equal(sawBodyChunk, true);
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

  it("rejects Node fetch-forbidden destination ports before connecting", async () => {
    const { client, requests } = createMockClient({ responseBody: RECEIPT_RESPONSE });
    await withInterceptedTcpConnect(async (attempts) => {
      await assert.rejects(
        () =>
          uploadExpenseReceipt(
            client,
            uploadExpenseReceiptInputSchema.parse({
              expense_id: 1,
              url: "https://cdn.example:22/receipt.jpg",
            }),
            { lookupIps: publicLookup, timeoutMs: 250, proxyEnv: noProxyEnv },
          ),
        /port is not allowed \(22\)/,
      );
      await assert.rejects(
        () =>
          uploadExpenseReceipt(
            client,
            uploadExpenseReceiptInputSchema.parse({
              expense_id: 1,
              url: "https://cdn.example:25/receipt.jpg",
            }),
            { lookupIps: publicLookup, timeoutMs: 250, proxyEnv: noProxyEnv },
          ),
        /port is not allowed \(25\)/,
      );
      assert.equal(attempts.length, 0);
    });
    assert.equal(requests.length, 0);
  });

  it("rejects a redirect to a forbidden destination port without connecting", async () => {
    const { client, requests } = createMockClient({ responseBody: RECEIPT_RESPONSE });
    const fetched: string[] = [];
    const fetchUrl: typeof fetch = async (input) => {
      const url = requestUrl(input);
      fetched.push(url);
      if (url === "https://cdn.example/go") {
        return new Response(null, { status: 302, headers: { Location: "https://cdn.example:22/secret.jpg" } });
      }
      throw new Error(`unexpected URL ${url}`);
    };
    await assert.rejects(
      () =>
        uploadExpenseReceipt(
          client,
          uploadExpenseReceiptInputSchema.parse({ expense_id: 1, url: "https://cdn.example/go" }),
          { fetchUrl, lookupIps: publicLookup, proxyEnv: noProxyEnv },
        ),
      /port is not allowed \(22\)/,
    );
    assert.deepEqual(fetched, ["https://cdn.example/go"]);
    assert.equal(requests.length, 0);
  });

  it("downloads through HTTP_PROXY using the pinned destination IP", async () => {
    const { client, requests } = createMockClient({ responseBody: RECEIPT_RESPONSE });
    const connects: string[] = [];
    const tunneledGets: Array<{ url: string | undefined; host: string | undefined }> = [];
    let nonConnectHits = 0;
    const proxy = http.createServer((_req, res) => {
      nonConnectHits += 1;
      res.writeHead(500);
      res.end();
    });
    proxy.on("connect", (req, clientSocket) => {
      connects.push(req.url ?? "");
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      let buf = Buffer.alloc(0);
      clientSocket.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        const headerEnd = buf.indexOf("\r\n\r\n");
        if (headerEnd === -1) {
          return;
        }
        const head = buf.subarray(0, headerEnd).toString("utf8");
        const lines = head.split("\r\n");
        const requestLine = lines[0] ?? "";
        const path = requestLine.split(" ")[1];
        const host = lines.find((line) => line.toLowerCase().startsWith("host:"))?.slice(5).trim();
        tunneledGets.push({ url: path, host });
        const body = Buffer.from(JPEG);
        clientSocket.write(
          `HTTP/1.1 200 OK\r\nContent-Type: image/jpeg\r\nContent-Length: ${body.byteLength}\r\n\r\n`,
        );
        clientSocket.write(body);
        clientSocket.end();
      });
    });
    await new Promise<void>((resolve) => {
      proxy.listen(0, "127.0.0.1", () => resolve());
    });
    const { port } = proxy.address() as AddressInfo;
    try {
      const result = await uploadExpenseReceipt(
        client,
        uploadExpenseReceiptInputSchema.parse({
          expense_id: 15296442,
          url: "http://cdn.example/receipt.jpg",
        }),
        {
          lookupIps: publicLookup,
          proxyEnv: { HTTP_PROXY: `http://127.0.0.1:${port}` },
        },
      );
      assert.equal(result.expense_id, 15296442);
      assert.deepEqual(connects, ["203.0.113.10:80"]);
      assert.equal(tunneledGets.length, 1);
      assert.equal(tunneledGets[0]?.url, "/receipt.jpg");
      assert.equal(tunneledGets[0]?.host, "cdn.example");
      assert.equal(nonConnectHits, 0);
      assert.equal(requests.length, 1);
    } finally {
      await new Promise<void>((resolve, reject) => {
        proxy.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
    }
  });

  it("reuses the CONNECT TLS tunnel for the origin GET and does not open a second destination connection", { timeout: 3000 }, async () => {
    const { client, requests } = createMockClient({ responseBody: RECEIPT_RESPONSE });
    const { cert, key } = await mintSelfSignedCert("cdn.example");
    const connects: string[] = [];
    const tunneledGets: Array<{ url: string | undefined; host: string | undefined }> = [];
    const proxy = http.createServer((_req, res) => {
      res.writeHead(500);
      res.end();
    });
    const tlsServer = tls.createServer({ cert, key, ALPNProtocols: ["http/1.1"] }, (cleartext) => {
      let buf = Buffer.alloc(0);
      cleartext.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        const head = parseOriginHttpHead(buf);
        if (head === undefined) {
          return;
        }
        tunneledGets.push(head);
        writeJpegReceipt(cleartext);
      });
    });
    proxy.on("connect", (req, clientSocket) => {
      connects.push(req.url ?? "");
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      tlsServer.emit("connection", clientSocket);
    });
    await new Promise<void>((resolve) => {
      proxy.listen(0, "127.0.0.1", () => resolve());
    });
    const { port } = proxy.address() as AddressInfo;
    const proxyEnv = { HTTPS_PROXY: `http://127.0.0.1:${port}` };
    try {
      const originAttempts = await withInterceptedTcpConnect(
        async (attempts) => {
          const result = await uploadExpenseReceipt(
            client,
            uploadExpenseReceiptInputSchema.parse({
              expense_id: 15296442,
              url: "https://cdn.example/receipt.jpg",
            }),
            {
              lookupIps: publicLookup,
              proxyEnv,
              fetchUrl: (input, init) =>
                pinnedHttpFetch(
                  new URL(requestUrl(input)),
                  ["203.0.113.10"],
                  init ?? {},
                  proxyEnv,
                  { ca: cert },
                ),
            },
          );
          assert.equal(result.expense_id, 15296442);
          return attempts;
        },
        { allowLoopback: true },
      );
      assert.deepEqual(connects, ["203.0.113.10:443"]);
      assert.equal(tunneledGets.length, 1);
      assert.equal(tunneledGets[0]?.url, "/receipt.jpg");
      assert.equal(tunneledGets[0]?.host, "cdn.example");
      assert.equal(originAttempts.length, 0);
      assert.equal(requests.length, 1);
    } finally {
      tlsServer.close();
      proxy.closeAllConnections();
      await closeHttpServer(proxy);
    }
  });

  it("CONNECT-tunnels HTTPS URL uploads through HTTP_PROXY to the pinned IP", async () => {
    const { client, requests } = createMockClient({ responseBody: RECEIPT_RESPONSE });
    const connects: string[] = [];
    const proxy = http.createServer((_req, res) => {
      res.writeHead(500);
      res.end();
    });
    proxy.on("connect", (req, socket) => {
      connects.push(req.url ?? "");
      socket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      socket.end();
    });
    await new Promise<void>((resolve) => {
      proxy.listen(0, "127.0.0.1", () => resolve());
    });
    const { port } = proxy.address() as AddressInfo;
    try {
      await assert.rejects(
        () =>
          uploadExpenseReceipt(
            client,
            uploadExpenseReceiptInputSchema.parse({
              expense_id: 1,
              url: "https://cdn.example/receipt.jpg",
            }),
            {
              lookupIps: publicLookup,
              timeoutMs: 500,
              proxyEnv: { HTTPS_PROXY: `http://127.0.0.1:${port}` },
            },
          ),
        /proxy CONNECT failed with HTTP 502/,
      );
      assert.deepEqual(connects, ["203.0.113.10:443"]);
      assert.equal(requests.length, 0);
    } finally {
      await new Promise<void>((resolve, reject) => {
        proxy.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
    }
  });

  it("NO_PROXY bypasses the proxy and still pins the validated address", async () => {
    const { client, requests } = createMockClient({ responseBody: RECEIPT_RESPONSE });
    await withInterceptedTcpConnect(async (attempts) => {
      await assert.rejects(
        () =>
          uploadExpenseReceipt(
            client,
            uploadExpenseReceiptInputSchema.parse({
              expense_id: 1,
              url: "http://cdn.example/receipt.jpg",
            }),
            {
              lookupIps: publicLookup,
              timeoutMs: 250,
              proxyEnv: { HTTP_PROXY: "http://127.0.0.1:9", NO_PROXY: "cdn.example" },
            },
          ),
        /ECONNREFUSED/,
      );
      assert.equal(attempts.length, 1);
      assert.equal(attempts[0]?.host, "203.0.113.10");
      assert.equal(attempts[0]?.port, 80);
    });
    assert.equal(requests.length, 0);
  });

  it("still rejects a private destination when HTTP_PROXY is set", async () => {
    const { client, requests } = createMockClient({ responseBody: RECEIPT_RESPONSE });
    let proxyHits = 0;
    const proxy = http.createServer((_req, res) => {
      proxyHits += 1;
      res.writeHead(200);
      res.end();
    });
    await new Promise<void>((resolve) => {
      proxy.listen(0, "127.0.0.1", () => resolve());
    });
    const { port } = proxy.address() as AddressInfo;
    try {
      await assert.rejects(
        () =>
          uploadExpenseReceipt(
            client,
            uploadExpenseReceiptInputSchema.parse({
              expense_id: 1,
              url: "http://intranet.example/receipt.jpg",
            }),
            {
              lookupIps: async () => ["10.0.0.5"],
              proxyEnv: { HTTP_PROXY: `http://127.0.0.1:${port}` },
            },
          ),
        /not allowed/,
      );
      assert.equal(proxyHits, 0);
      assert.equal(requests.length, 0);
    } finally {
      await new Promise<void>((resolve, reject) => {
        proxy.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
    }
  });

  it("rejects SOCKS proxies instead of falling back to unpinned fetch", async () => {
    const { client, requests } = createMockClient({ responseBody: RECEIPT_RESPONSE });
    await assert.rejects(
      () =>
        uploadExpenseReceipt(
          client,
          uploadExpenseReceiptInputSchema.parse({
            expense_id: 1,
            url: "https://cdn.example/receipt.jpg",
          }),
          {
            lookupIps: publicLookup,
            proxyEnv: { HTTPS_PROXY: "socks5://127.0.0.1:1080" },
          },
        ),
      /SOCKS proxies are not supported/,
    );
    assert.equal(requests.length, 0);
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
              fetchUrl: pinnedLoopbackFetch,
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
              fetchUrl: pinnedLoopbackFetch,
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
          fetchUrl: pinnedLoopbackFetch,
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
              fetchUrl: pinnedLoopbackFetch,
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
              fetchUrl: pinnedLoopbackFetch,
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
              fetchUrl: pinnedLoopbackFetch,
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

describe("receipt URL proxy and port policy", () => {
  it("matches Node fetch forbidden ports and keeps 80/443/8080 available", () => {
    assert.equal(isForbiddenReceiptPort(22), true);
    assert.equal(isForbiddenReceiptPort(25), true);
    assert.equal(isForbiddenReceiptPort(465), true);
    assert.equal(isForbiddenReceiptPort(80), false);
    assert.equal(isForbiddenReceiptPort(443), false);
    assert.equal(isForbiddenReceiptPort(8080), false);
    assert.doesNotThrow(() => assertAllowedReceiptPort(new URL("https://cdn.example/receipt.jpg")));
    assert.throws(() => assertAllowedReceiptPort(new URL("https://cdn.example:22/receipt.jpg")), /port is not allowed \(22\)/);
  });

  it("selects HTTP(S)_PROXY and honors NO_PROXY the way Node fetch does", () => {
    assert.equal(
      selectReceiptProxy(new URL("https://cdn.example/a"), {})?.href,
      undefined,
    );
    assert.equal(
      selectReceiptProxy(new URL("http://cdn.example/a"), { HTTP_PROXY: "http://127.0.0.1:8080" })?.href,
      "http://127.0.0.1:8080/",
    );
    assert.equal(
      selectReceiptProxy(new URL("https://cdn.example/a"), { HTTP_PROXY: "http://127.0.0.1:8080" })?.href,
      "http://127.0.0.1:8080/",
    );
    assert.equal(
      selectReceiptProxy(new URL("https://cdn.example/a"), {
        HTTPS_PROXY: "http://127.0.0.1:8443",
        HTTP_PROXY: "http://127.0.0.1:8080",
      })?.href,
      "http://127.0.0.1:8443/",
    );
    assert.equal(
      selectReceiptProxy(new URL("https://cdn.example/a"), {
        HTTP_PROXY: "http://127.0.0.1:8080",
        NO_PROXY: "cdn.example",
      }),
      undefined,
    );
    assert.equal(
      selectReceiptProxy(new URL("https://cdn.example/a"), { NO_PROXY: "*", HTTP_PROXY: "http://127.0.0.1:8080" }),
      undefined,
    );
    assert.equal(
      selectReceiptProxy(new URL("http://cdn.example/a"), {
        HTTP_PROXY: "http://127.0.0.1:8080",
        REQUEST_METHOD: "GET",
      }),
      undefined,
    );
    assert.equal(
      selectReceiptProxy(new URL("http://cdn.example/a"), {
        http_proxy: "",
        HTTP_PROXY: "http://127.0.0.1:8080",
      }),
      undefined,
    );
    assert.equal(
      selectReceiptProxy(new URL("http://[2001:db8::1]:8080/a"), {
        HTTP_PROXY: "http://127.0.0.1:8080",
        NO_PROXY: "[2001:db8::1]:8080",
      }),
      undefined,
    );
    assert.equal(
      selectReceiptProxy(new URL("http://[2001:db8::1]/a"), {
        HTTP_PROXY: "http://127.0.0.1:8080",
        NO_PROXY: "[2001:db8::1]:8080",
      })?.href,
      "http://127.0.0.1:8080/",
    );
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
