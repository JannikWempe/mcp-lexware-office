# Guide: Code Mode MCP server

This document explains how the `mcp-lexware-office` MCP server works and how to use it effectively.

## Distribution model

End users should consume `mcp-lexware-office` as a packaged Node MCP server, not by running TypeScript source files directly.

The package follows the standard TypeScript MCP layout:

- `bin` entries point to compiled JavaScript in `build/`.
- `files: ["build", "docs"]` keeps published tarballs small.
- `prepare` runs `npm run build` for GitHub installs, so `build/` does not need to be committed.

For GitHub installs, use an explicit GitHub package spec:

<!-- x-release-please-start-major -->
```json
"args": ["-y", "--package=github:JannikWempe/mcp-lexware-office#semver:^4", "lexware-office"]
```
<!-- x-release-please-end -->

After publishing to npm, use the npm package name instead:

```json
"args": ["-y", "--package=mcp-lexware-office", "lexware-office"]
```

For local development only, after cloning the repo and installing dependencies, it is fine to run the TypeScript source with `tsx`:

```json
"args": ["-y", "tsx", "/absolute/path/to/mcp-lexware-office/src/index.ts"]
```

## Why Code Mode

Endpoint-shaped MCP tools (one tool per API operation) are approachable, but the tool list becomes large and still cannot cover every Lexware API edge case perfectly.

This server uses a smaller tool surface:

1. `search` helps the model inspect a curated Lexware API catalog.
2. `execute` lets the model run a constrained API workflow using `lexware.request`.

This gives better coverage for:

- less common Lexware endpoints,
- multi-step reporting questions,
- pagination and aggregation,
- API behavior that needs catalog notes or examples,
- workflows that would otherwise require many narrowly shaped MCP tools.

## The two tools

### `search`

`search` runs a sandboxed JavaScript async arrow function against a curated OpenAPI-lite catalog in `src/lexware-spec.ts`.

The sandbox has two lookup helpers next to `spec`, so discovery stays compact instead of returning whole catalog sections:

- `find(query, { limit?, kinds? })` ranks operations, workflows and the explanatory `spec.info` sections (`kind: 'semantics'`) by the words of the query. It matches operation ids, paths, summaries, parameter names, tags and workflow keywords, including the German synonyms in the catalog (`beleg`, `umsatz`, `mahnungen`, …). Each match is `{ kind, id, method?, path?, summary, score, hint }`; `hint` says where to read the full entry. `limit` defaults to 8 (max 25); `kinds` narrows to `'operation'`, `'workflow'` and/or `'semantics'`.
- `describe(method, path)` returns a compact view of one operation: summary, description, parameters, request body summary and required fields, responses, notes and `docsUrl`. A concrete path such as `/v1/vouchers/<uuid>` resolves to its `{id}` template.

```js
async () => find('upload beleg')
// [{ kind: 'operation', id: 'uploadFile', method: 'POST', path: '/v1/files', hint: 'describe("POST", "/v1/files")', … },
//  { kind: 'workflow', id: 'fileHandling', hint: 'spec.workflows.fileHandling', … }, …]
```

`find` and `describe` are available in `execute` too.

`spec.sdk` is the reference for `execute`, by topic: `spec.sdk.lexware` (helper and type declarations), `.state`, `.behavior` (request log, budget, dry runs, writes) and `.examples`. The `execute` tool description only holds the safety rules and a short helper list, because clients such as Claude Code cut long descriptions.

Custom filters over `spec` still work:

```js
async () => {
  return Object.entries(spec.paths)
    .flatMap(([path, methods]) =>
      Object.entries(methods).map(([method, op]) => ({
        method,
        path,
        summary: op.summary,
        tags: op.tags
      }))
    )
    .filter(op => op.tags.includes('contacts'));
}
```

The `search` sandbox receives only the catalog. It does not receive the Lexware API key, Node globals, filesystem access, `fetch`, imports, or arbitrary network access.

### Connected account: `spec.info.account`

Both sandboxes see which Lexware organization the server is connected to in `spec.info.account`, so the model can confirm the account before reading or writing, and answer tax questions without calling `/v1/profile`:

```json
{
  "label": "Firma A",
  "organizationId": "aa93e8a8-2aa3-470b-b914-caad8a255dd8",
  "companyName": "Testfirma GmbH",
  "taxType": "net",
  "smallBusiness": false,
  "distanceSalesPrinciple": "DESTINATION",
  "businessFeatures": ["INVOICING", "BOOKKEEPING"]
}
```

- The server fetches `GET /v1/profile` on the first `search` or `execute` call and caches it for the process lifetime. The request doesn't count against `maxRequests` and doesn't appear in `requests`.
- The name and email of the user who created the API key (`profile.created`) are left out.
- On failure the profile fields are replaced by `error`, e.g. `"profile unavailable: auth (HTTP 401)"`. The lookup is retried after a minute, or on the next call after a timeout or 429. Without `LEXWARE_OFFICE_API_KEY`, `search` still works and no request is made.
- `search` waits at most a second for the lookup. If it takes longer, `error` is `"profile still loading; check again in a later call"` while it continues in the background; `execute` waits for it (up to 5 s).
- `label` is `LEXWARE_OFFICE_ACCOUNT_LABEL`, if set. Use it to tell several server instances apart, e.g. one per company.

### `execute`

`execute` uses the same sandbox (including `find` and `describe`) plus one host capability: `lexware.request`.

Example:

```js
async () => {
  const response = await lexware.request({
    method: 'GET',
    path: '/v1/contacts',
    query: { name: 'Muster', page: 0, size: 10 }
  });

  if (!response.ok) {
    return { status: response.status, errorCategory: response.errorCategory, data: response.data };
  }

  return response.data;
}
```

`lexware.request`:

- calls only relative `/v1/...` Lexware API paths,
- rejects absolute URLs and external hosts,
- hides the API key from sandboxed code,
- rate-limits host requests to one every 600 ms by default (a buffer below Lexware's 2 requests/second),
- retries a `GET` once when Lexware answers `429`, after `Retry-After` if it is ≤ 5 s or after a 1–2 s backoff if the header is missing, and holds back queued requests for that wait (writes are never retried; the wait counts against the 30 s `execute` timeout, the retry against `maxRequests`),
- returns JSON/text or binary metadata,
- serves reference data from the [response cache](#response-cache) when it was fetched before,
- adds operation metadata when the request matches the catalog,
- allows unknown `/v1/...` paths for API coverage gaps.

Useful helper methods are also exposed inside `execute`:

```ts
declare const lexware: {
  request<T = unknown>(input: LexwareRequest): Promise<LexwareResponse<T>>;
  json(input: LexwareRequest): Promise<unknown>;
  paginate<T = unknown>(input: LexwareRequest, options?: { maxPages?: number }): Promise<T[]>;
  requireNumber(row: unknown, fieldPath: string): number;
  requireMoney(row: unknown, fieldPath: string): number;
  sumMoney(rows: unknown[], fieldPath: string): number;
  sumVouchers(rows: unknown[], fieldPath?: string): { cents: number; counted: number; skipped: unknown[] };
  formatMoney(cents: number, currency?: string): string;
  updateVoucher(id: string, patch: Record<string, unknown>, options?: { expectedVersion?: number; allowFileRemoval?: boolean }): Promise<{ before: unknown; after: unknown; changed: string[]; requested: string[]; notApplied: string[]; sideEffects: string[] }>;
  uploadVoucherFile(input: FileInput & { waitForExtraction?: boolean | { timeoutMs?: number } }): Promise<{ fileId: string; voucherId: string; sent: UploadSent; voucher?: unknown; extraction: 'done' | 'pending' | 'skipped'; warnings?: string[]; waitError?: string }>;
  attachFileToVoucher(voucherId: string, input: FileInput): Promise<{ fileId: string; sent: UploadSent }>;
  voucherWarnings(voucher: unknown): string[];
  sleep(ms: number): Promise<void>;
  findVouchers(criteria: { voucherNumber?: string; contactName?: string | RegExp; amount?: number; currency?: string; dateFrom?: string; dateTo?: string; voucherType?: string; voucherStatus?: string }, options?: { maxPages?: number }): Promise<Array<{ row: unknown; score: number; matched: string[] }>>;
};

type FileInput = { contentPath?: string; contentBase64?: string; filename?: string; contentType?: string }; // one of contentPath or contentBase64
type UploadSent = { bytes: number; parts: Array<{ name: string; filename?: string; bytes: number; sha256: string }> };
```

`lexware.sleep(ms)` waits inside the sandbox, e.g. between polls. One call waits at most 10,000 ms; the 30 s `execute` timeout bounds the total, and cancelling the call ends the wait. `uploadVoucherFile`, `voucherWarnings` and `attachFileToVoucher` are described in [Upload helpers](#upload-helpers-uploadvoucherfile-and-attachfiletovoucher).

`lexware.sumVouchers(rows, fieldPath = 'totalAmount')` sums `/v1/voucherlist` rows like `sumMoney`, but returns `unchecked` vouchers without an amount in `skipped` instead of throwing, e.g. in expense reports. Any other row without the amount still throws. The sum is incomplete when `skipped` is not empty, so report those vouchers.

`lexware.updateVoucher` updates a bookkeeping voucher without the usual `PUT /v1/vouchers/{id}` pitfalls, in 3 requests (`GET`, `PUT`, `GET`) against `maxRequests`:

- It starts from the current voucher, drops the read-only fields (`id`, `organizationId`, `voucherStatus`, `contactName`, `createdDate`, `updatedDate`) and applies `patch` shallowly: arrays such as `voucherItems` are replaced as a whole. Set `voucherStatus: 'open'` in `patch` to finalize an `unchecked` voucher; with an allowlist, that needs a `?finalize` entry (see [Write allowlist](#write-allowlist)).
- `useCollectiveContact: true` in `patch` also drops `contactId`; a `contactId` in `patch` without `useCollectiveContact` drops a current `useCollectiveContact`.
- It sends the current `version`; `patch.version` is rejected. With `expectedVersion` set, a voucher at a different version throws without writing.
- Lexware permanently deletes files left out of a PUT. The helper keeps `files` and throws without writing if the merged `files` would drop a current file id, unless `allowFileRemoval: true`. A hand-built `PUT /v1/vouchers/{id}` through `lexware.request` is rejected before sending if its body isn't a JSON object with a `files` array; an explicit `files: []` is sent and deletes all attached files.
- A non-OK PUT throws with the normalized Lexware `issues`. If the re-read after a successful PUT fails (e.g. `maxRequests` is used up), the error says the PUT went through; don't repeat it. After a successful PUT it re-reads the voucher, throws if a kept file is gone, and returns `before`, `after` and these key lists:
  - `changed`: top-level keys that differ between `before` and `after` (ignoring `version` and `updatedDate`).
  - `requested`: `patch` keys that differ from `before`.
  - `notApplied`: `patch` keys the re-read voucher doesn't hold. Lexware can answer 200 without keeping a change, e.g. on `unchecked` vouchers. A sent `yyyy-MM-dd` `voucherDate` or `dueDate` matches the returned timestamp, `'119.00'` matches `119`, and fields Lexware adds to `voucherItems` are ignored.
  - `sideEffects`: `changed` keys not in `patch`, which Lexware derived itself, e.g. `contactName` after `useCollectiveContact: true`.

```js
async () => {
  const { changed } = await lexware.updateVoucher('VOUCHER_ID', { remark: 'Checked' }, { expectedVersion: 3 });
  return changed;
}
```

`lexware.findVouchers` checks whether a document is already in Lexware before you upload it. The `voucherNumber` filter of `GET /v1/voucherlist` matches exactly, so differently formatted numbers slip through; the helper also finds those:

- It first queries the exact `voucherNumber` (1 request). With `dateFrom` and `dateTo` it then always pages `/v1/voucherlist` within `dateFrom`..`dateTo` (`voucherDateFrom`/`voucherDateTo`, `yyyy-MM-dd`), because an exact hit can belong to another supplier, adds exact hits outside the window, and scores the rows locally: 1 + pages requests against `maxRequests`. A window with more than `maxPages` pages (default 4, i.e. 1,000 vouchers) throws after its first page instead of checking only part of it: narrow the window, or raise `maxPages` and `maxRequests`.
- `voucherNumber` is optional: `contactName` and/or `amount` alone work when `dateFrom` and `dateTo` are given. Without a `voucherNumber` the window is required (otherwise it throws before any request); with a `voucherNumber` but no window, an exact-number miss throws instead of scanning, and exact hits are returned without looking for differently formatted numbers.
- Lexware may store a different `voucherNumber` than the document shows (observed: a payment reference instead of the booking code), so pass `amount`, `contactName` and a window too.
- `voucherNumber` is compared ignoring case, spaces, dashes, dots and the leading zeros of the first digit group (`123 456 7890` = `1234567890`, `RE-0042` = `RE-42`). `contactName` is a case-insensitive substring or `RegExp`, `amount` matches `totalAmount` within ±0.01, and rows in another `currency` are dropped.
- Voucherlist rows of `unchecked` vouchers can lack `totalAmount`; amount matching skips those rows instead of failing.
- `voucherType` defaults to the bookkeeping types `purchaseinvoice,purchasecreditnote,salesinvoice,salescreditnote` (pass `'any'` to include sales documents such as `invoice` and `creditnote`), `voucherStatus` to `any`.
- It returns candidates sorted by `score` with the criteria that `matched`: `voucherNumber` 8, `amount` 4, `contactName` 2, `date` (inside the window) 1, so a number match always ranks first. Rows matching only the date are left out. It never decides whether a candidate is a duplicate; check them yourself.

```js
async () => {
  const candidates = await lexware.findVouchers({ voucherNumber: '123 456 7890', amount: 119, contactName: 'Muster', dateFrom: '2026-02-01', dateTo: '2026-04-30' });
  return candidates.slice(0, 5).map(({ row, score, matched }) => ({ id: row.id, voucherNumber: row.voucherNumber, score, matched }));
}
```

### State between `execute` calls

Each `execute` call runs in a fresh sandbox. To hand intermediate results to the next call, `execute` (not `search`) has a small key/value store in server memory:

```ts
declare const state: {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  keys(): Promise<string[]>;
};
```

- Values are stored as JSON, as `JSON.stringify` would serialize them, so `get` returns a copy, or `undefined` for a missing key. `set` throws for values that are not JSON-serializable (`undefined`, functions, `BigInt`, cycles); remove a key with `delete`.
- Limits: 1 MB per serialized value, 10 MB and 1,000 keys in total, keys of 1 to 256 characters. A `set` over a limit throws and keeps the previous value.
- An entry expires 1 hour after it was last read or written.
- The store lives in the server process: a restart clears it, nothing is written to disk. All `execute` calls of the server share it, so use a distinct key per task, run one batch of a task at a time (there is no locking between parallel calls) and delete the key when done.
- A [dry run](#dry-runs) reads the stored state, but its changes are discarded when the call ends, so previewing a batch doesn't advance the real job. Its reads don't reset the 1 hour expiry either.
- `state` calls are not Lexware requests: they don't count against `maxRequests` and don't appear in `requests`.

Use it for work that doesn't fit one call (2 requests/s, 30 s timeout, `maxRequests` ≤ 50), e.g. a report that needs one detail `GET` per voucher. The first call stores the ids and a cursor:

```js
async () => {
  const rows = await lexware.paginate({ path: '/v1/voucherlist', query: { voucherType: 'purchaseinvoice', voucherStatus: 'open,paid,paidoff,transferred,sepadebit', voucherDateFrom: '2026-01-01', voucherDateTo: '2026-03-31', size: 250 } });
  await state.set('q1-input-tax', { ids: rows.map(row => row.id), cursor: 0, taxCents: 0 });
  return { vouchers: rows.length };
}
```

Each later call (with `maxRequests: 25`) processes the next batch and accumulates the totals, saving the cursor after each voucher so a timeout loses no progress; the last one returns the summary and cleans up:

```js
async () => {
  const job = await state.get('q1-input-tax');
  if (job === undefined) throw new Error('No job stored (expired or server restarted): run the first call again');
  for (const id of job.ids.slice(job.cursor, job.cursor + 20)) {
    const voucher = await lexware.json({ path: `/v1/vouchers/${id}` });
    job.taxCents += lexware.requireMoney(voucher, 'totalTaxAmount');
    job.cursor += 1;
    await state.set('q1-input-tax', job); // keeps the progress if the call times out
  }
  if (job.cursor < job.ids.length) return { done: job.cursor, of: job.ids.length };
  await state.delete('q1-input-tax');
  return { vouchers: job.ids.length, inputTax: lexware.formatMoney(job.taxCents) };
}
```

### Response cache

Reference data rarely changes but is needed by many workflows, so the server keeps successful `GET` responses of these operations in memory for 1 hour and answers repeated requests from there, also in later `execute` calls:

- `GET /v1/posting-categories`, `/v1/profile`, `/v1/countries`, `/v1/payment-conditions`, `/v1/print-layouts` (`cacheTtlSeconds` in `spec.paths`).

How it behaves:

- Only `2xx` responses with JSON data are cached. Errors, text and binary responses are always fetched.
- The cache key is the path, the query (in any order), `accept` and `includeAllHeaders`.
- A cache hit is not sent: it doesn't count against `maxRequests`, doesn't wait for the rate limiter, and the response carries `cached: true`, without the `x-ratelimit-*`, `x-request-id` and `retry-after` headers of the original request. It appears in `requests` as `{ "method": "GET", "path": "/v1/posting-categories", "status": 200, "ok": true, "write": false, "sent": false, "cached": true, "durationMs": 0 }`, or in `readsSummary.cached` when reads are summarized.
- Every write the server sends clears the whole cache when it is sent and again when it completes, whatever its outcome. While a write is in flight, reads skip the cache. Writes that are not sent (blocked, [dry runs](#dry-runs)) keep it.
- `lexware.request({ path: '/v1/posting-categories', cache: false })` skips the cache and stores the fresh response.
- Lists and details of business data (vouchers, invoices, contacts, ...) are never cached, so polls such as waiting for a voucher to leave `blank` always see the current state. To hand such data to the next call, use [`state`](#state-between-execute-calls).
- The cache lives in the server process, holds at most 200 responses and 5 MB (least recently used first out), and is cleared by a restart. Changes made outside this server, e.g. in the Lexware web app, show up after at most an hour; pass `cache: false` if you need them sooner.
- Set `LEXWARE_OFFICE_CACHE=off` to disable it.

### Tool results and metadata

Both tools return a JSON text block (`{ ok, result, logs }`, plus `requestCount`, `requests` and possibly `readsSummary` for `execute`, and `dryRun`/`plannedWrites` for a [dry run](#dry-runs); `error` instead of `result` on failure, with `isError: true`). The same object is also returned as `structuredContent`. No `outputSchema` is declared because `result` is arbitrary. `logs` keeps the first 25 `console` entries of a call, each up to 8,000 characters; a final entry says how many more were dropped.

Results whose JSON exceeds 24,000 characters are shrunk structurally, so the text block stays valid JSON: arrays keep their leading items followed by a `"[truncated: N more items]"` element, the largest object values are shrunk first (down to a `"[truncated: N chars]"` marker), objects with too many keys keep their leading keys plus a `"[truncated]"` entry naming the dropped ones, and long strings are clipped. `ok`, `requestCount`, `requests`, `readsSummary` and `dryRun` are kept whole unless they alone come close to the limit. A top-level `truncated: { originalChars, note }` field then signals that the result is incomplete. Summarize or filter inside `execute` to avoid it.

`lexware.request` responses include only the headers useful for follow-up logic: `content-type`, `content-length`, `content-disposition`, `location`, `retry-after`, `x-request-id` and `x-ratelimit-*`. Pass `includeAllHeaders: true` to get every upstream header.

`requests` is an audit log of the HTTP attempts `execute` made, in the order the attempts finished — present on success and on failure. Every write and every non-OK, errored or unsent attempt is always listed. Successful reads, including [cache hits](#response-cache), are listed too, unless there are more than 5 of them; then they are left out of `requests` and counted in `readsSummary` instead, e.g. `{ "count": 18, "byStatus": { "200": 18 }, "totalDurationMs": 6120 }`, plus `cached` for the reads answered by the [response cache](#response-cache).

```json
{ "method": "POST", "path": "/v1/invoices", "status": 201, "ok": true, "write": true, "sent": true, "durationMs": 412 }
```

Failed attempts (blocked writes, network errors, timeouts, cancellations) carry `error` instead of `status`/`ok`; a retried `429` shows up as two entries. `sent` tells whether the request reached `fetch`: `false` means Lexware never saw it (blocked, cancelled while queued, or answered from the [response cache](#response-cache) with `cached: true`). A write with `error` and `sent: true`, or answered with `504`, also carries `"outcome": "unknown"` — it may have been applied by Lexware (e.g. aborted after sending, or the gateway timed out while Lexware kept processing), so reconcile with a `GET` before retrying it. Entries never contain headers, query values, bodies, or the API key. Use it after a failed execution to see which writes already succeeded before retrying. `requestCount` is the number of HTTP attempts actually sent to Lexware — the `requests` entries with `sent: true` plus the reads counted in `readsSummary` except its `cached` ones, so a retried `429` counts twice and a cache hit not at all. `maxRequests` (default 10, max 50) bounds exactly that: requests rejected before sending (invalid input, blocked writes, cancelled while queued) don't count, and an attempt beyond the budget is not sent and fails with `Execution exceeded maxRequests=N` (it appears in `requests` with that `error` and `sent: false`).

### Dry runs

Call `execute` with `dryRun: true` to preview what a script would write before it touches real bookkeeping data:

- Reads (`GET`) run normally, so the script can still make data-dependent decisions. They count against `maxRequests` as usual.
- Writes (`POST`, `PUT`, `PATCH`, `DELETE`) are not sent and don't count against `maxRequests`. `lexware.request` returns a synthetic response instead: `{ ok: true, status: 0, statusText: 'DRY RUN – not sent', dryRun: true, request, planned }`, without `data`. `lexware.json` returns `undefined` for it.
- `planned` is what would have been sent: `{ method, path, query, operationId?, contentType?, body?, rawBody?, bytes?, sha256?, multipart?, blocked? }`. For `contentPath` parts the host still reads and hashes the file, with the usual `LEXWARE_OFFICE_UPLOAD_DIRS` checks, so `planned.multipart` lists the exact `bytes` and `sha256` per file part. `bodyBase64` bodies show `bytes` and `sha256`.
- The tool result adds `dryRun: true` and `plannedWrites`, which lists every planned write in order. Bodies larger than 4,000 characters are shrunk structurally there; the script itself sees them whole in `response.planned`. If the whole result is too large, `plannedWrites` is shrunk like `result`, while `requests` still lists every planned write.
- In `requests`, planned writes appear with `status: 0`, `sent: false` and `dryRun: true`.
- A dry run plans at most 100 writes; the next write fails with `Dry run exceeded 100 planned writes`.

A script that needs a write's response, e.g. the `id` of a created contact or the `voucherId` of an upload, gets no data in a dry run. Branch on it:

```js
async () => {
  const created = await lexware.request({ method: 'POST', path: '/v1/contacts', body: contact });
  if (created.dryRun) return { planned: created.planned };
  return lexware.json({ path: `/v1/contacts/${created.data.id}` });
}
```

The SDK helpers handle dry runs themselves: `lexware.updateVoucher` reads the voucher, plans the `PUT` and returns `{ before, dryRun: true, planned, changed, requested }` without the verification read (side effects show only after a real `PUT`); `lexware.uploadVoucherFile` returns `{ dryRun: true, planned, extraction: 'skipped' }` without polling, and `lexware.attachFileToVoucher` returns `{ dryRun: true, planned }`.

Dry runs also work while writes are disabled or not allowlisted: nothing is sent, so they are a safe way to preview with a read-only server. A write the [permissions](#permissions) would reject is still planned, and its `blocked` field says why a real run would reject it.

Cancellation: when the client cancels a `search`/`execute` call, the execution ends with `Execution cancelled by client` and in-flight Lexware requests are aborted (they appear in `requests` with a cancelled `error`). The same happens when `execute` hits its 30 s timeout (`Execution timed out after 30000ms`). A single Lexware request times out after 25 s.

Tools carry MCP annotations and titles so clients can label and gate them:

- `search` — `readOnlyHint: true`, `idempotentHint: true`, `openWorldHint: false`.
- `execute` — `openWorldHint: true`, `idempotentHint: false`; `readOnlyHint`/`destructiveHint` follow the write mode at server startup (`readOnlyHint: true` when writes are blocked, `destructiveHint: true` when `LEXWARE_OFFICE_ALLOW_WRITES=true`, also with a write allowlist).

The server also sends short `instructions` at initialization (search before execute starting with `find`, check `spec.info.account`, `spec.info.writesEnabled` and `spec.info.writePolicy`, aggregate inside `execute`). It is built on MCP TypeScript SDK v2 and negotiates both the 2025-era `initialize` handshake and protocol revision 2026-07-28.

## Prompts

The server also ships recurring workflows as MCP prompts (`prompts/list`, `prompts/get`). Clients usually offer them as slash commands or a prompt picker. A prompt returns one user message that states the task and the server's current write mode, then lists the steps and caveats of the matching `spec.workflows` entries. The text is rendered from the catalog, so it always matches the server version you run.

| Prompt | Arguments (all optional) | Workflows |
| --- | --- | --- |
| `upload-receipts` | `files`: absolute paths, comma- or newline-separated; `mode` | `uploadReceipts`, `reconcileBeforeUpload` |
| `revenue-report` | `dateFrom`, `dateTo` (`yyyy-MM-dd`); `basis`: `invoiced` (default), `paid` or `net` | `calculateInvoicedRevenue`, `calculatePaidRevenue` or `calculateNetRevenueFromInvoiceDetails`, plus `spec.info.financeReportingSemantics` |
| `profit-report` | `dateFrom`, `dateTo` | `calculateInvoicedRevenue`, `listBookkeepingExpenses`, plus `spec.info.financeReportingSemantics` |
| `create-invoice` | `customer`, `details`, `mode` | `findContact`, `createAndFinalizeSalesDocument` |

When an argument is missing or empty, the model asks the user; with only one of `dateFrom` and `dateTo` given, it asks for the other; a missing `basis` uses the default and states the assumption. `mode` applies to the write prompts:

- `apply` (default): send the writes once the checks pass and the user agreed to them.
- `preview`: run the writes as [dry runs](#dry-runs) and send none.

Write prompts follow the server configuration:

- On a read-only server, the prompt says so first: the model does the read-only steps (for `upload-receipts`, the duplicate check) and only previews the writes.
- With `LEXWARE_OFFICE_WRITE_ALLOW`, the prompt names the writes it needs that the allowlist blocks, e.g. `POST /v1/invoices?finalize=true` when only drafts are allowed.

## Skills

The same workflows are also served as skills through the MCP Skills extension (`io.modelcontextprotocol/skills`, [SEP-2640](https://github.com/modelcontextprotocol/ext-skills)), for clients that load skills from MCP servers. The server declares the extension in its capabilities and answers `skills/list`, `skills/get`, `resources/read` and `resources/directory/read`; `resources/list` lists the `SKILL.md` files:

| Skill | URI |
| --- | --- |
| `upload-receipts` | `skill://lexware-office/upload-receipts/SKILL.md` |
| `revenue-report` | `skill://lexware-office/revenue-report/SKILL.md` |
| `profit-report` | `skill://lexware-office/profit-report/SKILL.md` |
| `create-invoice` | `skill://lexware-office/create-invoice/SKILL.md` |

Each `SKILL.md` has the prompt's name as frontmatter, its description plus when to use the skill, and the prompt's text as its body. Skills take no arguments, so the body is the prompt without any: the model asks the user for the period, files or customer, and write skills send the writes once the user agreed to them. Like the prompts, write skills start with the server's write mode, rendered once at startup.

## Binary-safe file uploads

### Upload helpers: `uploadVoucherFile` and `attachFileToVoucher`

Uploading a Beleg creates a bookkeeping voucher that starts in status `blank` until Lexware's text recognition fills in number, date, contact and amounts (observed: a few seconds, up to about 15 s). `lexware.uploadVoucherFile` uploads and waits for that within one `execute` call:

```js
async () => {
  const { fileId, voucherId, extraction, voucher, warnings, sent } = await lexware.uploadVoucherFile({ contentPath: '/absolute/path/to/receipt.pdf' });
  return { fileId, voucherId, extraction, status: voucher?.voucherStatus, warnings, sent };
}
```

- Pass `contentPath`, or `contentBase64` with a `filename`. `contentType` defaults from the extension: `pdf`, `jpg`/`jpeg`, `png`, `xml`.
- It `POST`s `/v1/files` with `type=voucher` and throws if the upload fails or returns no `voucherId`.
- It then polls `GET /v1/vouchers/{voucherId}` after 2, 4 and 8 s and once more at the timeout (`waitForExtraction: { timeoutMs }`, default and at most 15,000) until the status is no longer `blank`. That's up to 5 requests and about 15 s, so one waiting upload fills most of an `execute` call (30 s timeout). For several files, upload them with `waitForExtraction: false` and read the vouchers in a later call; run a `findVouchers` duplicate check in its own call before a waiting upload.
- `extraction` is `done` (`voucher` holds the recognized voucher), `pending` (still `blank` at the timeout: `GET` the voucher in a later call) or `skipped` (`waitForExtraction: false`). It never uploads again. If waiting fails (a poll error or `maxRequests` used up), it returns `extraction: 'pending'` with `waitError`, still with `fileId`, `voucherId` and `sent`, because the upload itself went through.
- With `extraction: 'done'`, `warnings` lists signs that the text recognition misread the receipt (`lexware.voucherWarnings` of the recognized voucher): a sales type (`salesinvoice`, `salescreditnote`), no `voucherItems`, an item without `amount` or `categoryId`, no `totalGrossAmount` (e.g. for a foreign-currency document), no `voucherNumber`, no `voucherDate`, or neither `contactId` nor `useCollectiveContact`. The list is not exhaustive (it can't tell your own company from a supplier, for example), so still compare number, date, gross amount, supplier and category with the document.

For a voucher you read later, after batch uploads (`waitForExtraction: false`) or `extraction: 'pending'`, `lexware.voucherWarnings(voucher)` returns the same warnings without a request. Pass the voucher from `GET /v1/vouchers/{id}`; while it is still `blank`, it returns a single warning that recognition is still running.

```js
async () => {
  const voucherIds = ['<voucherId from the upload>'];
  const checked = [];
  for (const id of voucherIds) {
    const voucher = await lexware.json({ path: `/v1/vouchers/${id}` });
    checked.push({ id, status: voucher.voucherStatus, warnings: lexware.voucherWarnings(voucher) });
  }
  return checked;
}
```

`lexware.attachFileToVoucher(voucherId, { contentPath })` attaches a file to an existing voucher via `POST /v1/vouchers/{id}/files` (1 request) and returns `{ fileId, sent }`. Later voucher updates must keep that file id; `lexware.updateVoucher` does that for you.

Both helpers are writes and follow the same rules as the raw request modes below.

### Request modes

Three binary-safe upload modes are supported in addition to the legacy `rawBody=true` string-based multipart. Prefer `multipart` with `contentPath` — the file's bytes never pass through the model or the sandbox.

### `multipart` with `contentPath` — host reads a local file (preferred)

For multipart uploads (e.g. `/v1/files`, `/v1/vouchers/{id}/files`), pass the file's absolute path. The host reads the file from disk outside the QuickJS sandbox and builds `FormData` with `Blob` parts:

```js
async () => {
  const response = await lexware.request({
    method: 'POST',
    path: '/v1/files',
    multipart: [
      { name: 'file', contentType: 'application/pdf', contentPath: '/absolute/path/to/receipt.pdf' },
      { name: 'type', value: 'voucher' },
    ],
  });
  // response.sent echoes what was uploaded for integrity checks:
  // { bytes, parts: [{ name, filename, bytes, sha256 }] }
  return { id: response.data?.id, sent: response.sent };
}
```

- `contentPath` is disabled unless the server sets `LEXWARE_OFFICE_UPLOAD_DIRS` (see [Upload directories](#upload-directories)); the file must lie inside one of those directories. Without it, use `contentBase64`.
- `contentPath` must be an absolute path to a regular file on the machine running the MCP server (25 MB cap; Lexware itself accepts voucher files up to 5 MB).
- In Docker, `contentPath` refers to the container's filesystem: mount the directory and set `LEXWARE_OFFICE_UPLOAD_DIRS` to the container path (e.g. `-v /host/dir:/data:ro -e LEXWARE_OFFICE_UPLOAD_DIRS=/data`), then pass `/data/...` paths.
- `filename` defaults to the `contentPath` basename.
- Uploads are writes: they require `LEXWARE_OFFICE_ALLOW_WRITES=true`. Check `spec.info.writesEnabled` to branch early.

### `multipart` with `contentBase64` — binary FormData parts

When the bytes are only available as base64 (e.g. fetched externally), use `contentBase64` instead of `contentPath`. The host decodes the base64 outside the sandbox:

```js
{ name: 'file', filename: 'receipt.pdf', contentType: 'application/pdf', contentBase64: 'JVBERi0x...' }
```

### `bodyBase64` — raw binary body

Send a raw (non-multipart) binary request body by base64-encoding it and setting `bodyBase64`. The host decodes the base64 and sends the raw bytes. `contentType` defaults to `application/octet-stream`. Not usable on multipart endpoints like `/v1/files` — those reject non-multipart bodies before sending (see below).

Key constraints:
- `body`, `bodyBase64`, and `multipart` are mutually exclusive — set at most one per request.
- `value`, `contentBase64`, and `contentPath` are mutually exclusive within a single multipart part — set exactly one.
- GET requests may not include any body mode.
- Invalid base64 and unreadable or non-allowlisted `contentPath` files are rejected before the request is sent.
- Endpoints cataloged as `multipart/form-data` reject `body`/`bodyBase64` up front (instead of an opaque Lexware 500) unless an explicit `contentType` containing `multipart/` and a boundary marks a deliberately hand-rolled body.
- Requests with binary payloads echo `response.sent` (`bytes`, `sha256` per part) so callers can verify what was uploaded.

### Upload directories

`LEXWARE_OFFICE_UPLOAD_DIRS` is the allowlist of directories `contentPath` may read from, separated by the platform path delimiter (`:` on macOS/Linux, `;` on Windows):

```json
{
  "LEXWARE_OFFICE_ALLOW_WRITES": "true",
  "LEXWARE_OFFICE_UPLOAD_DIRS": "/Users/me/Documents/Belege:/Users/me/Downloads"
}
```

- Unset or empty → `contentPath` is disabled; `contentBase64` and `bodyBase64` still work.
- Both the directories and the file are resolved with `realpath`, so symlinks cannot escape the allowlist. Subdirectories are allowed.
- Paths outside the allowlist get one uniform error, whether or not the file exists.
- The write gate runs first: with writes disabled, uploads are blocked before any file is touched. A [dry run](#dry-runs) is the exception: it reads and hashes the file to plan the upload, with the same directory checks, but never sends it.

### Legacy `rawBody=true`

The original `rawBody=true` mode is preserved for backward compatibility. It sends a string body verbatim (UTF-8 encoded) and is adequate for text-based multipart (e.g. manually constructed ASCII boundaries). It is **not** binary-safe for arbitrary byte sequences — use `multipart` with `contentPath`/`contentBase64` or `bodyBase64` for true binary payloads.

## Permissions

**The server is read-only by default.** Because `execute` is a single powerful tool (not separate per-operation MCP tools), writes are blocked unless explicitly opted in.

To enable writes, set:

```json
{
  "LEXWARE_OFFICE_ALLOW_WRITES": "true"
}
```

`LEXWARE_OFFICE_READ_ONLY=true` is a hard block that overrides `ALLOW_WRITES=true`:

```json
{
  "LEXWARE_OFFICE_READ_ONLY": "true"
}
```

Priority order (highest wins):

1. `LEXWARE_OFFICE_READ_ONLY=true` → writes always blocked. It fails closed: any value other than empty or `false` (e.g. `TRUE`, `1`, `yes`) counts.
2. `LEXWARE_OFFICE_ALLOW_WRITES=true` → writes allowed
3. Default (neither set) → writes blocked

When writes are blocked, `POST`, `PUT`, `PATCH`, and `DELETE` requests are rejected with a clear error message. An `execute` call with `dryRun: true` never sends writes, so it runs regardless of the write mode and flags blocked writes in `plannedWrites` instead (see [Dry runs](#dry-runs)).

Important behavior:

- Default read-only mirrors how Cloudflare's OAuth scope template defaults to read-only; Lexware API keys have no equivalent OAuth scopes, so the MCP server provides the safety boundary.
- Writes should only be enabled when the user explicitly needs a write operation.
- Even with writes enabled, a `PUT /v1/vouchers/{id}` whose body has no `files` array is rejected, because Lexware would permanently delete the attached files.
- The API key remains in the host process and is never exposed to sandboxed code.

### Write allowlist

With writes enabled, `LEXWARE_OFFICE_WRITE_ALLOW` narrows them down to a list. Unset allows every write; set, only the listed writes are allowed:

```json
{
  "LEXWARE_OFFICE_ALLOW_WRITES": "true",
  "LEXWARE_OFFICE_WRITE_ALLOW": "POST /v1/files, POST /v1/vouchers/{id}/files, PUT /v1/vouchers/{id}"
}
```

- Entries are separated by commas or newlines. Each is either `METHOD /v1/path` using the catalog's path template, or an operationId (`uploadFile, uploadFileToVoucher, updateVoucher` is equivalent to the example above). Path parameter names don't matter: `{id}` matches `{subscriptionId}`.
- Sales document endpoints with a `finalize` parameter (invoices, quotations, order confirmations, credit notes, delivery notes) only allow drafts unless the entry ends in `?finalize`: `POST /v1/invoices` creates drafts only, `POST /v1/invoices?finalize` also allows `finalize=true`. Any `finalize` value other than `false` counts as finalizing.
- Bookkeeping vouchers are finalized through the body's `voucherStatus`, so `?finalize` also applies to `PUT /v1/vouchers/{id}` (`updateVoucher`) and `POST /v1/vouchers` (`createVoucher`). Without it, a `PUT` may only omit `voucherStatus` or send `unchecked` (sending `open` finalizes, even for an already open voucher, and `null` counts as finalizing too), and a `POST` must send `voucherStatus: 'unchecked'` (Lexware creates an open voucher when it is omitted or `null`). Another spelling of the key, such as `VoucherStatus`, must be `unchecked` as well. A body the server can't read as a JSON object counts as finalizing. Behavior change: a plain `createVoucher` entry no longer allows creating open vouchers; add `POST /v1/vouchers?finalize` for that.
- Entries that don't name a cataloged write (typos, read endpoints, `?finalize` on an endpoint without it) and an empty value stop the server at startup with an error.
- Writes to paths not in the catalog, and write paths containing an encoded `/` or `\` (`%2F`, `%5C`) or a `;` (also `%3B`), are always blocked while an allowlist is set.
- Blocked writes are rejected before sending (`sent: false` in `requests`), don't count against `maxRequests`, and the error lists the allowed writes.
- `spec.info.writePolicy` shows the policy to the model: `{ enabled, allow }`, where `allow` is `'all'` or the list of allowed writes in `METHOD /v1/template` form.
- `LEXWARE_OFFICE_READ_ONLY=true` and a missing `ALLOW_WRITES=true` still block every write; the allowlist only narrows enabled writes.

## Migrating: `contentPath` requires `LEXWARE_OFFICE_UPLOAD_DIRS`

This change ships in 3.0.0; installs pinned to `#semver:^2` do not receive it. Use the package spec from [Distribution model](#distribution-model).

`multipart` `contentPath` uploads used to read any absolute path on the server machine. They now only read files inside the directories listed in `LEXWARE_OFFICE_UPLOAD_DIRS`, and are disabled when it is unset. If you upload local files via `contentPath`, add the directories holding them (see [Upload directories](#upload-directories)); in Docker, set it to the mounted container path. `contentBase64` uploads are unaffected.

## Migrating from 1.x

Version 1.x shipped a second, legacy server with one MCP tool per Lexware operation (`get-contacts`, `create-invoice`, `upload-file`, ...). Version 2.0.0 removed it; Code Mode is the only server.

To migrate a 1.x config:

1. Use the package spec from [Distribution model](#distribution-model) (or the npm package once published).
2. Use the `lexware-office` binary. (`lexware-office-v2` still works as a deprecated alias and prints a deprecation warning on startup.)
3. Remove any `disabledTools` lists — permissioning is now env-based (see [Permissions](#permissions)).
4. Writes are now blocked by default. Set `LEXWARE_OFFICE_ALLOW_WRITES=true` if you need create/update/finalize/upload operations.

Interaction pattern changes for the model:

Read operations — instead of `get-contacts` with filters:

```js
async () => {
  return await lexware.json({
    path: '/v1/contacts',
    query: { name: 'Muster', page: 0, size: 10 }
  });
}
```

Detail operations — instead of `get-contact-details` with an id:

```js
async () => {
  const contactId = '00000000-0000-0000-0000-000000000000';
  return await lexware.json({ path: `/v1/contacts/${contactId}` });
}
```

Create/update operations — instead of `create-contact`/`update-contact`:

```js
async () => {
  const response = await lexware.request({
    method: 'POST',
    path: '/v1/contacts',
    body: {
      version: 0,
      roles: { customer: {} },
      company: { name: 'Muster GmbH' },
      addresses: {
        billing: [{ street: 'Musterstraße 1', zip: '12345', city: 'Musterstadt', countryCode: 'DE' }]
      }
    }
  });

  return { status: response.status, ok: response.ok, data: response.data };
}
```

Reporting and aggregation — pagination and aggregation now happen inside one sandboxed execution instead of several tool calls:

```js
async () => {
  const rows = await lexware.paginate({
    path: '/v1/voucherlist',
    query: { voucherType: 'invoice', voucherStatus: 'paid', size: 100 }
  }, { maxPages: 5 });

  return {
    count: rows.length,
    totalAmount: lexware.formatMoney(lexware.sumMoney(rows, 'totalAmount'))
  };
}
```

Users who still need the legacy tool-per-endpoint server can pin the final 1.x release: `github:JannikWempe/mcp-lexware-office#semver:^1`.
