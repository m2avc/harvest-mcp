import dns, { type LookupAddress } from "node:dns";
import { readFile, stat } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import { basename } from "node:path";
import { pipeline, Readable, type Transform } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

import { z } from "zod";

import {
  abortError,
  DEFAULT_TIMEOUT_MS,
  isAbortError,
  throwIfAborted,
  type HarvestClient,
} from "../harvest-client.js";

/** Harvest API v2 does not document a receipt size cap; 8 MB is a local sanity limit. */
export const MAX_RECEIPT_BYTES = 8 * 1024 * 1024;
export const MAX_RECEIPT_REDIRECTS = 10;

export const RECEIPT_CONTENT_TYPES = [
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/heic",
  "application/pdf",
] as const;

export type ReceiptContentType = (typeof RECEIPT_CONTENT_TYPES)[number];

const receiptContentTypeSchema = z.enum(RECEIPT_CONTENT_TYPES);

const HEIC_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "heim", "heis", "hevm", "hevs"]);
const HEIF_CONTAINER_BRANDS = new Set(["mif1", "msf1", "miaf"]);

/** Plain ZodObject for MCP SDK introspection (`registerTool` inputSchema). */
export const uploadExpenseReceiptFieldsSchema = z
  .object({
    expense_id: z.coerce.number().int().positive(),
    file_path: z.string().min(1).optional(),
    url: z.string().min(1).optional(),
    filename: z.string().min(1).max(255).optional(),
    content_type: receiptContentTypeSchema.optional(),
  })
  .strict();

/** Refined schema — run in the tool handler, not as `inputSchema`. */
export const uploadExpenseReceiptInputSchema = uploadExpenseReceiptFieldsSchema.superRefine((value, ctx) => {
  const hasPath = value.file_path !== undefined;
  const hasUrl = value.url !== undefined;
  if (hasPath === hasUrl) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message:
        "Provide exactly one receipt source: file_path (a local file readable by the harvest-rest process) or url (http/https). Do not pass both.",
      path: hasPath ? ["url"] : ["file_path"],
    });
  }
});

export const deleteExpenseReceiptInputSchema = z
  .object({
    expense_id: z.coerce.number().int().positive(),
    confirm: z.literal(true),
  })
  .strict();

export type UploadExpenseReceiptInput = z.infer<typeof uploadExpenseReceiptInputSchema>;
export type DeleteExpenseReceiptInput = z.infer<typeof deleteExpenseReceiptInputSchema>;

export type ExpenseReceiptMetadata = {
  url: string | null;
  file_name: string | null;
  file_size: number | null;
  content_type: string | null;
};

export type UploadExpenseReceiptResult = {
  expense_id: number;
  receipt: ExpenseReceiptMetadata;
};

export type DeleteExpenseReceiptResult = {
  expense_id: number;
  receipt: null;
};

export type LookupIps = (hostname: string, signal?: AbortSignal) => Promise<string[]>;

export type UploadReceiptIo = {
  /** Used only for `url` sources. Never send Harvest Authorization or Harvest-Account-Id. */
  fetchUrl?: typeof fetch;
  readLocalFile?: (filePath: string, maxBytes: number) => Promise<Uint8Array>;
  /** Resolve hostname to addresses before connect. Used to reject private/loopback destinations. */
  lookupIps?: LookupIps;
  timeoutMs?: number;
  signal?: AbortSignal;
};

const BLOCKED_DESTINATIONS = new BlockList();
BLOCKED_DESTINATIONS.addSubnet("0.0.0.0", 8, "ipv4");
BLOCKED_DESTINATIONS.addSubnet("10.0.0.0", 8, "ipv4");
BLOCKED_DESTINATIONS.addSubnet("100.64.0.0", 10, "ipv4");
BLOCKED_DESTINATIONS.addSubnet("127.0.0.0", 8, "ipv4");
BLOCKED_DESTINATIONS.addSubnet("169.254.0.0", 16, "ipv4");
BLOCKED_DESTINATIONS.addSubnet("172.16.0.0", 12, "ipv4");
BLOCKED_DESTINATIONS.addSubnet("192.168.0.0", 16, "ipv4");
BLOCKED_DESTINATIONS.addAddress("::", "ipv6");
BLOCKED_DESTINATIONS.addAddress("::1", "ipv6");
BLOCKED_DESTINATIONS.addSubnet("fc00::", 7, "ipv6");
BLOCKED_DESTINATIONS.addSubnet("fe80::", 10, "ipv6");
BLOCKED_DESTINATIONS.addSubnet("ff00::", 8, "ipv6");

const MAX_CONTENT_DISPOSITION_CHARS = 1024;

function blockedDestinationError(hostname: string): Error {
  return new Error(
    `Receipt URL host is not allowed (${hostname}). Loopback, private, link-local, unique-local, and metadata addresses are rejected on the initial URL and every redirect.`,
  );
}

function ipv4MappedAddress(address: string): string | undefined {
  const lower = address.toLowerCase();
  if (!lower.startsWith("::ffff:")) {
    return undefined;
  }
  const rest = address.slice("::ffff:".length);
  if (isIP(rest) === 4) {
    return rest;
  }
  const halves = rest.split(":");
  if (halves.length === 2 && halves.every((part) => /^[0-9a-fA-F]{1,4}$/.test(part))) {
    const high = Number.parseInt(halves[0]!, 16);
    const low = Number.parseInt(halves[1]!, 16);
    return `${(high >> 8) & 0xff}.${high & 0xff}.${(low >> 8) & 0xff}.${low & 0xff}`;
  }
  return undefined;
}

export function isBlockedReceiptIp(address: string): boolean {
  const mapped = ipv4MappedAddress(address);
  if (mapped !== undefined) {
    return isBlockedReceiptIp(mapped);
  }
  const version = isIP(address);
  if (version === 4) {
    return BLOCKED_DESTINATIONS.check(address, "ipv4");
  }
  if (version === 6) {
    return BLOCKED_DESTINATIONS.check(address, "ipv6");
  }
  return true;
}

export function isBlockedReceiptHostname(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost")) {
    return true;
  }
  if (host === "metadata.google.internal" || host.endsWith(".metadata.google.internal")) {
    return true;
  }
  return false;
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) {
    return promise;
  }
  if (signal.aborted) {
    return Promise.reject(abortError());
  }
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      signal.removeEventListener("abort", onAbort);
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort);
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export async function defaultLookupIps(hostname: string, signal?: AbortSignal): Promise<string[]> {
  throwIfAborted(signal);
  const records = await raceAbort(
    new Promise<LookupAddress[]>((resolve, reject) => {
      dns.lookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(addresses);
      });
    }),
    signal,
  );
  return records.map((record) => record.address);
}

/**
 * Reject loopback / private / link-local / unique-local / metadata destinations
 * before connecting. Returns the validated addresses so the hop can pin TCP to
 * those IPs (custom `lookup`) and keep Host / TLS SNI on the original hostname.
 */
export async function assertPublicReceiptUrl(
  url: URL,
  lookupIps: LookupIps = defaultLookupIps,
  signal?: AbortSignal,
): Promise<string[]> {
  throwIfAborted(signal);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("url must be an http or https URL. Other schemes are not fetched, and no auth headers are forwarded.");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (hostname.length === 0) {
    throw new Error("url must include a hostname.");
  }
  if (isBlockedReceiptHostname(hostname)) {
    throw blockedDestinationError(hostname);
  }
  if (isIP(hostname) !== 0) {
    if (isBlockedReceiptIp(hostname)) {
      throw blockedDestinationError(hostname);
    }
    return [hostname];
  }
  let addresses: string[];
  try {
    addresses = await raceAbort(Promise.resolve(lookupIps(hostname, signal)), signal);
  } catch (error) {
    if (isAbortError(error)) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Receipt URL host could not be resolved (${hostname}): ${message}`);
  }
  if (addresses.length === 0 || addresses.some((address) => isBlockedReceiptIp(address))) {
    throw blockedDestinationError(hostname);
  }
  return addresses;
}

export function extensionForReceiptType(type: ReceiptContentType): string {
  switch (type) {
    case "image/jpeg":
      return "jpg";
    case "image/png":
      return "png";
    case "image/gif":
      return "gif";
    case "image/heic":
      return "heic";
    case "application/pdf":
      return "pdf";
    default: {
      const _never: never = type;
      return _never;
    }
  }
}

function bytesStartWith(bytes: Uint8Array, signature: readonly number[]): boolean {
  if (bytes.length < signature.length) {
    return false;
  }
  for (let i = 0; i < signature.length; i += 1) {
    if (bytes[i] !== signature[i]) {
      return false;
    }
  }
  return true;
}

function readFourCc(bytes: Uint8Array, offset: number): string | undefined {
  if (offset + 4 > bytes.length) {
    return undefined;
  }
  return String.fromCharCode(bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!, bytes[offset + 3]!);
}

function ftypBrands(bytes: Uint8Array): string[] {
  // ISO BMFF: size (4) + 'ftyp' (4) + major_brand (4) + minor_version (4) + compatible_brands[]
  if (bytes.length < 12 || readFourCc(bytes, 4) !== "ftyp") {
    return [];
  }
  const boxSize = (bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!;
  const end = boxSize === 0 ? bytes.length : Math.min(bytes.length, boxSize);
  const brands: string[] = [];
  const major = readFourCc(bytes, 8);
  if (major) {
    brands.push(major);
  }
  for (let offset = 16; offset + 4 <= end; offset += 4) {
    const brand = readFourCc(bytes, offset);
    if (brand) {
      brands.push(brand);
    }
  }
  return brands;
}

function isHeicFtyp(bytes: Uint8Array): boolean {
  const brands = ftypBrands(bytes);
  if (brands.length === 0) {
    return false;
  }
  if (brands.some((brand) => brand === "avif" || brand === "avis")) {
    return false;
  }
  if (brands.some((brand) => HEIC_BRANDS.has(brand))) {
    return true;
  }
  // Generic HEIF containers (mif1/msf1/miaf) without an AVIF brand are treated as HEIC/HEIF.
  return brands.some((brand) => HEIF_CONTAINER_BRANDS.has(brand));
}

/**
 * Detect JPEG / PNG / GIF / HEIC / PDF from magic bytes. Do not use the filename extension.
 */
export function sniffReceiptContentType(bytes: Uint8Array): ReceiptContentType | undefined {
  if (bytes.length < 12) {
    return undefined;
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytesStartWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return "image/png";
  }
  if (
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  if (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) {
    return "application/pdf";
  }
  // PDF may start with a UTF-8 BOM or a few whitespace bytes.
  let pdfOffset = 0;
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    pdfOffset = 3;
  }
  while (pdfOffset < Math.min(bytes.length, 1024) && bytes[pdfOffset]! <= 0x20) {
    pdfOffset += 1;
  }
  if (
    pdfOffset > 0 &&
    bytes[pdfOffset] === 0x25 &&
    bytes[pdfOffset + 1] === 0x50 &&
    bytes[pdfOffset + 2] === 0x44 &&
    bytes[pdfOffset + 3] === 0x46
  ) {
    return "application/pdf";
  }
  if (isHeicFtyp(bytes)) {
    return "image/heic";
  }
  return undefined;
}

export function sanitizeReceiptFilename(raw: string | undefined, type: ReceiptContentType): string {
  const fallback = `receipt.${extensionForReceiptType(type)}`;
  if (raw === undefined) {
    return fallback;
  }
  const base = basename(raw.replace(/\\/g, "/")).replace(/[\u0000-\u001f]/g, "").trim();
  if (base.length === 0 || base === "." || base === "..") {
    return fallback;
  }
  return base.slice(0, 255);
}

export function filenameFromContentDisposition(header: string | null | undefined): string | undefined {
  if (header === null || header === undefined || header.length > MAX_CONTENT_DISPOSITION_CHARS) {
    return undefined;
  }
  const encoded = /filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;]+)/i.exec(header);
  if (encoded?.[1]) {
    const value = encoded[1].trim().replace(/^["']|["']$/g, "");
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }
  // Quoted class excludes both `"` and `\` so `\\.` and the class are disjoint (no ReDoS).
  const plain = /filename\s*=\s*("(?:\\.|[^"\\])*"|[^;]+)/i.exec(header);
  if (!plain?.[1]) {
    return undefined;
  }
  return plain[1].trim().replace(/^["']|["']$/g, "").replace(/\\"/g, '"');
}

export function safeUrlForError(url: URL): string {
  return `${url.origin}${url.pathname}`;
}

export function assertHttpUrl(value: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("url must be an absolute http or https URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("url must be an http or https URL. Other schemes are not fetched, and no auth headers are forwarded.");
  }
  if (parsed.hostname.length === 0) {
    throw new Error("url must include a hostname.");
  }
  return parsed;
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

async function cancelBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Ignore cancel failures on already-consumed or mocked bodies.
  }
}

async function readResponseBytesCapped(response: Response, maxBytes: number): Promise<Uint8Array> {
  const lengthHeader = response.headers.get("content-length");
  if (lengthHeader !== null && /^\d+$/.test(lengthHeader.trim())) {
    const declared = Number(lengthHeader.trim());
    if (declared > maxBytes) {
      await cancelBody(response);
      throw receiptTooLargeError(declared, maxBytes);
    }
  }

  if (response.body === null) {
    const buffer = new Uint8Array(await response.arrayBuffer());
    if (buffer.byteLength > maxBytes) {
      throw receiptTooLargeError(buffer.byteLength, maxBytes);
    }
    return buffer;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (value === undefined) {
      continue;
    }
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw receiptTooLargeError(total, maxBytes);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function receiptTooLargeError(actual: number, maxBytes: number): Error {
  return new Error(
    `Receipt is ${actual} bytes; maximum allowed is ${maxBytes} bytes (8 MB). Harvest API v2 does not document a receipt size limit.`,
  );
}

function receiptTypeError(): Error {
  return new Error(
    `Receipt must be JPEG, PNG, GIF, HEIC, or PDF (detected from file bytes, not the file extension). Allowed content types: ${RECEIPT_CONTENT_TYPES.join(", ")}.`,
  );
}

export async function defaultReadLocalFile(filePath: string, maxBytes: number): Promise<Uint8Array> {
  let fileStat;
  try {
    fileStat = await stat(filePath);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Cannot read receipt file_path (${filePath}): ${message}`);
  }
  if (!fileStat.isFile()) {
    throw new Error(`file_path must point to a regular file readable by the harvest-rest process (${filePath}).`);
  }
  if (fileStat.size > maxBytes) {
    throw receiptTooLargeError(fileStat.size, maxBytes);
  }
  return new Uint8Array(await readFile(filePath));
}

type DownloadedReceipt = {
  bytes: Uint8Array;
  filenameHint: string | undefined;
};

async function downloadReceiptFromUrl(
  sourceUrl: string,
  options: {
    fetchImpl?: typeof fetch;
    timeoutMs: number;
    signal?: AbortSignal;
    maxBytes: number;
    lookupIps: LookupIps;
  },
): Promise<DownloadedReceipt> {
  throwIfAborted(options.signal);
  let current = assertHttpUrl(sourceUrl);

  const maxAttempts = MAX_RECEIPT_REDIRECTS + 1;
  for (let hop = 0; hop < maxAttempts; hop += 1) {
    throwIfAborted(options.signal);
    const response = await fetchUrlHop(
      options.fetchImpl,
      current,
      options.timeoutMs,
      options.signal,
      options.lookupIps,
      async (res) => {
        if (isRedirectStatus(res.status)) {
          const location = res.headers.get("location");
          await cancelBody(res);
          if (location === null || location.trim().length === 0) {
            throw new Error(`Receipt URL redirected without a Location header (${safeUrlForError(current)}).`);
          }
          let next: URL;
          try {
            next = new URL(location, current);
          } catch {
            throw new Error(`Receipt URL redirected to an invalid Location (${safeUrlForError(current)}).`);
          }
          if (next.protocol !== "http:" && next.protocol !== "https:") {
            throw new Error(
              `Receipt URL redirected to a non-http(s) Location (${next.protocol}). Auth headers are never forwarded.`,
            );
          }
          return { kind: "redirect" as const, next };
        }
        if (!res.ok) {
          await cancelBody(res);
          throw new Error(`Receipt URL returned HTTP ${res.status} (${safeUrlForError(current)}).`);
        }
        const filenameHint =
          filenameFromContentDisposition(res.headers.get("content-disposition")) ?? filenameFromPathname(current.pathname);
        const bytes = await readResponseBytesCapped(res, options.maxBytes);
        return { kind: "body" as const, bytes, filenameHint };
      },
    );

    if (response.kind === "redirect") {
      current = response.next;
      continue;
    }
    return { bytes: response.bytes, filenameHint: response.filenameHint };
  }

  throw new Error(`Receipt URL exceeded ${MAX_RECEIPT_REDIRECTS} redirects (${safeUrlForError(current)}).`);
}

function filenameFromPathname(pathname: string): string | undefined {
  const base = basename(pathname);
  if (base.length === 0 || base === "/" || base === "." || base === "..") {
    return undefined;
  }
  try {
    return decodeURIComponent(base);
  } catch {
    return base;
  }
}

function pinnedDnsLookup(addresses: string[]): NonNullable<https.RequestOptions["lookup"]> {
  const entries: LookupAddress[] = addresses.map((address) => ({
    address,
    family: isIP(address) === 6 ? 6 : 4,
  }));
  return (hostname, options, callback) => {
    const cb = typeof options === "function" ? options : callback;
    const opts = typeof options === "function" || options === undefined ? {} : options;
    if (typeof cb !== "function") {
      return;
    }
    if (opts.all === true) {
      cb(null, entries);
      return;
    }
    const first = entries[0]!;
    cb(null, first.address, first.family);
  };
}

function incomingToFetchHeaders(raw: http.IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) {
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        headers.append(key, item);
      }
    } else {
      headers.append(key, value);
    }
  }
  return headers;
}

/** Fetch forbids a body on these statuses; `new Response(stream)` throws. */
function httpStatusMustHaveNullBody(status: number): boolean {
  return status === 101 || status === 103 || status === 204 || status === 205 || status === 304;
}

function compressedDecoderFor(encoding: string): Transform {
  if (encoding === "gzip" || encoding === "x-gzip") {
    return createGunzip();
  }
  if (encoding === "deflate") {
    return createInflate();
  }
  if (encoding === "br") {
    return createBrotliDecompress();
  }
  throw new Error(`Receipt URL used an unsupported Content-Encoding (${encoding}).`);
}

function decodeHttpBody(res: http.IncomingMessage, headers: Headers): Readable {
  const encoding = String(res.headers["content-encoding"] ?? "")
    .split(",")[0]
    ?.trim()
    .toLowerCase();
  if (encoding === undefined || encoding.length === 0 || encoding === "identity") {
    return res;
  }
  headers.delete("content-encoding");
  headers.delete("content-length");
  const decoder = compressedDecoderFor(encoding);
  const destroySource = (): void => {
    if (!res.destroyed) {
      res.destroy();
    }
  };
  decoder.on("close", destroySource);
  decoder.on("error", destroySource);
  pipeline(res, decoder, (error) => {
    if (error !== null && error !== undefined) {
      if (!decoder.destroyed) {
        decoder.destroy(error);
      }
      destroySource();
    }
  });
  return decoder;
}

/**
 * Connect only to `addresses` already checked by `assertPublicReceiptUrl`.
 * Host and TLS SNI stay on the original hostname so certificates still verify.
 */
export function pinnedHttpFetch(url: URL, addresses: string[], init: RequestInit): Promise<Response> {
  const transport = url.protocol === "https:" ? https : http;
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const method = init.method ?? "GET";
  const headers: http.OutgoingHttpHeaders = { Accept: "*/*", "Accept-Encoding": "identity" };
  if (init.headers !== undefined) {
    new Headers(init.headers).forEach((value, key) => {
      headers[key] = value;
    });
  }
  const options: https.RequestOptions = {
    method,
    agent: false,
    lookup: pinnedDnsLookup(addresses),
    signal: init.signal ?? undefined,
    headers,
  };
  if (isIP(hostname) === 0) {
    options.servername = hostname;
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let req: http.ClientRequest;
    const settleReject = (error: unknown): void => {
      if (settled) {
        return;
      }
      settled = true;
      reject(error instanceof Error ? error : new Error(String(error)));
      req?.destroy();
    };
    const settleResolve = (response: Response): void => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(response);
    };

    req = transport.request(url, options, (res) => {
      try {
        const status = res.statusCode ?? 0;
        const responseHeaders = incomingToFetchHeaders(res.headers);
        if (method === "HEAD" || httpStatusMustHaveNullBody(status)) {
          res.resume();
          settleResolve(
            new Response(null, {
              status,
              statusText: res.statusMessage ?? "",
              headers: responseHeaders,
            }),
          );
          return;
        }
        const decoded = decodeHttpBody(res, responseHeaders);
        const body = Readable.toWeb(decoded) as ReadableStream<Uint8Array>;
        settleResolve(
          new Response(body, {
            status,
            statusText: res.statusMessage ?? "",
            headers: responseHeaders,
          }),
        );
      } catch (error) {
        res.destroy();
        settleReject(error);
      }
    });
    req.on("error", settleReject);
    req.on("close", () => {
      settleReject(new Error(`Receipt URL closed before a response (${safeUrlForError(url)}).`));
    });
    req.on("upgrade", (_res, socket) => {
      socket.destroy();
      settleReject(new Error(`Receipt URL attempted a protocol upgrade (${safeUrlForError(url)}).`));
    });
    req.on("information", (info) => {
      if (info.statusCode === 101) {
        settleReject(new Error(`Receipt URL attempted a protocol upgrade (${safeUrlForError(url)}).`));
      }
    });
    req.end();
  });
}

/**
 * Timeout stays armed from DNS through `onResponse` so a slow lookup, connect,
 * or body cannot hang after headers arrive. Caller AbortSignal is combined with
 * the timeout. No Harvest Authorization / Harvest-Account-Id headers are sent.
 * Default hops pin TCP to the validated addresses; injected `fetchUrl` is for tests.
 */
async function fetchUrlHop<T>(
  fetchImpl: typeof fetch | undefined,
  url: URL,
  timeoutMs: number,
  external: AbortSignal | undefined,
  lookupIps: LookupIps,
  onResponse: (response: Response) => Promise<T>,
): Promise<T> {
  const useTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0;
  const controller = new AbortController();
  const onExternalAbort = (): void => {
    controller.abort();
  };

  if (external !== undefined) {
    if (external.aborted) {
      controller.abort();
    } else {
      external.addEventListener("abort", onExternalAbort);
    }
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  if (useTimeout) {
    timer = setTimeout(() => {
      controller.abort();
    }, timeoutMs);
  }

  try {
    const addresses = await assertPublicReceiptUrl(url, lookupIps, controller.signal);
    const requestInit: RequestInit = {
      method: "GET",
      redirect: "manual",
      headers: {
        Accept: "*/*",
        "Accept-Encoding": "identity",
      },
      signal: controller.signal,
    };
    const response =
      fetchImpl === undefined
        ? await pinnedHttpFetch(url, addresses, requestInit)
        : await fetchImpl(url, requestInit);
    return await onResponse(response);
  } catch (error) {
    if (isAbortError(error)) {
      if (external?.aborted) {
        throw abortError();
      }
      throw new Error(`Receipt URL fetch timed out after ${timeoutMs}ms (${safeUrlForError(url)}).`);
    }
    throw error;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    external?.removeEventListener("abort", onExternalAbort);
  }
}

function resolveSniffedType(bytes: Uint8Array, declared?: ReceiptContentType): ReceiptContentType {
  const sniffed = sniffReceiptContentType(bytes);
  if (sniffed === undefined) {
    throw receiptTypeError();
  }
  if (declared !== undefined && declared !== sniffed) {
    throw new Error(
      `Declared content_type ${declared} does not match sniffed type ${sniffed}. Type is taken from file bytes, not the extension or caller hint.`,
    );
  }
  return sniffed;
}

export function pickReceiptMetadata(expense: unknown): ExpenseReceiptMetadata | null {
  if (expense === null || typeof expense !== "object") {
    return null;
  }
  const receipt = (expense as { receipt?: unknown }).receipt;
  if (receipt === null || receipt === undefined) {
    return null;
  }
  if (typeof receipt !== "object") {
    return null;
  }
  const rec = receipt as Record<string, unknown>;
  return {
    url: typeof rec.url === "string" ? rec.url : null,
    file_name: typeof rec.file_name === "string" ? rec.file_name : null,
    file_size: typeof rec.file_size === "number" ? rec.file_size : null,
    content_type: typeof rec.content_type === "string" ? rec.content_type : null,
  };
}

export async function uploadExpenseReceipt(
  client: HarvestClient,
  input: UploadExpenseReceiptInput,
  io: UploadReceiptIo = {},
): Promise<UploadExpenseReceiptResult> {
  throwIfAborted(io.signal);

  const maxBytes = MAX_RECEIPT_BYTES;
  let bytes: Uint8Array;
  let filenameHint: string | undefined;

  if (input.file_path !== undefined && input.url !== undefined) {
    throw new Error(
      "Provide exactly one receipt source: file_path (a local file readable by the harvest-rest process) or url (http/https). Do not pass both.",
    );
  }

  if (input.file_path !== undefined) {
    const readLocal = io.readLocalFile ?? defaultReadLocalFile;
    bytes = await readLocal(input.file_path, maxBytes);
    filenameHint = basename(input.file_path);
  } else if (input.url !== undefined) {
    const downloaded = await downloadReceiptFromUrl(input.url, {
      fetchImpl: io.fetchUrl,
      timeoutMs: io.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      signal: io.signal,
      maxBytes,
      lookupIps: io.lookupIps ?? defaultLookupIps,
    });
    bytes = downloaded.bytes;
    filenameHint = downloaded.filenameHint;
  } else {
    throw new Error(
      "Provide exactly one receipt source: file_path (a local file readable by the harvest-rest process) or url (http/https).",
    );
  }

  if (bytes.byteLength > maxBytes) {
    throw receiptTooLargeError(bytes.byteLength, maxBytes);
  }

  const type = resolveSniffedType(bytes, input.content_type);
  const filename = sanitizeReceiptFilename(input.filename ?? filenameHint, type);
  const form = new FormData();
  form.append("receipt", new File([bytes], filename, { type }));

  const expense = await client.request<unknown>({
    method: "PATCH",
    path: `/expenses/${input.expense_id}`,
    body: form,
  });

  const receipt = pickReceiptMetadata(expense);
  if (receipt === null) {
    throw new Error(
      "Harvest accepted the receipt upload but the updated expense has no receipt metadata (url, file_name, file_size, content_type).",
    );
  }

  return { expense_id: input.expense_id, receipt };
}

export async function deleteExpenseReceipt(
  client: HarvestClient,
  expenseId: number,
): Promise<DeleteExpenseReceiptResult> {
  const expense = await client.request<unknown>({
    method: "PATCH",
    path: `/expenses/${expenseId}`,
    body: { delete_receipt: true },
  });
  const receipt = pickReceiptMetadata(expense);
  if (receipt !== null) {
    throw new Error("Harvest still returned receipt metadata after delete_receipt=true.");
  }
  return { expense_id: expenseId, receipt: null };
}
