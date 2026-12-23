import { lexwareSdkDeclaration, stateDeclaration } from './lexware-sandbox-sdk.js';
import { lexwareSpec } from './lexware-spec.js';

// What the model reads about the execute sandbox: the tool description, and the full reference it points to, spec.sdk.
// Claude Code cuts descriptions of upfront tools after 4,096 characters, so the description holds the safety rules and
// the helper list, and everything else goes into the reference. server-stdio.test.ts checks the length.

export const MAX_TOOL_DESCRIPTION_CHARS = 4_096;

export const executeDescription = `Execute a Lexware Office API workflow by running a JavaScript async arrow function in a sandbox: no API key, filesystem, process, imports, fetch or other network access.

Use search first for endpoints and workflows; do not guess Lexware paths from memory. Full reference in the spec global (search and execute): spec.sdk.lexware (declarations and types), spec.sdk.state, spec.sdk.behavior, spec.sdk.examples. Read spec.sdk.lexware before first using a helper beyond request, json and paginate.

Safety rules:
- Read-only by default: POST, PUT, PATCH and DELETE are blocked unless the server was started with LEXWARE_OFFICE_ALLOW_WRITES=true. Check spec.info.writesEnabled, and spec.info.writePolicy.allow for the permitted writes.
- dryRun: true previews writes: reads run, writes are not sent and are listed in plannedWrites. Such a write returns no data: branch on response.dryRun before using e.g. a new id. Use it when the user should review a write.
- Update bookkeeping vouchers with lexware.updateVoucher, not a hand-built PUT: Lexware permanently deletes files missing from the PUT's files array. A PUT without files is rejected.
- Before uploading a document, check for duplicates with lexware.findVouchers.
- The result's requests lists every write attempt, also when execution failed: check it before retrying. outcome 'unknown' means Lexware may have applied the write; reconcile with a GET first. Writes are never retried automatically.

Globals: spec, find, describe (as in search), console, and

lexware.request({ method?, path, query?, body?, multipart?, accept?, cache? }) // relative /v1/... paths; returns { ok, status, data?, text?, issues?, ... }, also for non-OK
lexware.json(request) // the data; throws on non-OK or non-JSON
lexware.paginate(request, { maxPages? }) // all rows of a paged GET
lexware.requireNumber(row, field), requireMoney(row, field) // strict; money is integer cents
lexware.sumMoney(rows, field) // cents; throws on missing amounts
lexware.sumVouchers(rows, field?) // voucherlist rows: { cents, counted, skipped }; report skipped (unchecked vouchers without amount)
lexware.formatMoney(cents, currency?)
lexware.updateVoucher(id, patch, { expectedVersion?, allowFileRemoval? }) // 3 requests; keeps files, verifies
lexware.uploadVoucherFile({ contentPath }) // waits for text recognition: up to 5 requests, 15 s; one per call
lexware.attachFileToVoucher(voucherId, { contentPath })
lexware.voucherWarnings(voucher) // signs of misread receipts
lexware.findVouchers({ voucherNumber?, contactName?, amount?, dateFrom?, dateTo? }) // ranked candidates
lexware.sleep(ms)
state.get(key), set(key, value), delete(key), keys() // async; survives across execute calls

Uploads: pass an absolute contentPath (needs LEXWARE_OFFICE_UPLOAD_DIRS); never inline file bytes in code.

Limits: 30 s and maxRequests (default 10, max 50) per call, about 2 requests/s. Split larger work into batches and keep ids, a cursor and partial totals in state (see spec.sdk.examples). Aggregate in the script and return only what is needed: large results are truncated.

Example:

async () => {
  const response = await lexware.request({ path: '/v1/contacts', query: { page: 0, size: 5 } });
  return { status: response.status, data: response.data };
}`;

const cachedPaths = Object.entries(lexwareSpec.paths).filter(([, methods]) => methods.get?.cacheTtlSeconds !== undefined).map(([path]) => path);
const cacheNote = `Reference data (GET ${cachedPaths.join(', ')}; cacheTtlSeconds in spec.paths) is cached across execute calls. A cache hit returns response.cached: true, appears in requests with cached: true and sent: false, and costs no maxRequests and no rate-limit wait. Every write sent clears the cache; pass cache: false to lexware.request to force a fresh read.`;

const behavior = `lexware.request returns all HTTP responses, including non-OK, as LexwareResponse. Check response.ok/status for recovery logic, or use lexware.json(...) / lexware.paginate(...) when you want non-OK or non-JSON responses to throw. To update a bookkeeping voucher, use lexware.updateVoucher instead of a hand-built PUT: files missing from the PUT's files array are deleted permanently, and a PUT without a files array is rejected. Before uploading a document, check for an existing voucher with lexware.findVouchers; unlike the exact voucherlist voucherNumber filter, it also matches differently formatted numbers. A GET answered with 429 is retried once automatically after Retry-After (if <= 5s) or, without that header, a 1-2s backoff; writes are never retried.

The tool result includes requests: one { method, path, status?, ok?, error?, write, sent, cached?, outcome?, durationMs } entry per HTTP attempt, also when execution failed — check it to see which writes already succeeded before retrying. Every write and every non-OK, errored, or unsent attempt is always listed; when there are more than 5 successful reads (cache hits included), those reads are replaced by readsSummary: { count, byStatus, totalDurationMs, cached? }. A write with outcome: 'unknown' (sent=true, with error or status 504) may have been applied by Lexware; reconcile via a GET before retrying it.

maxRequests bounds the HTTP attempts actually sent to Lexware, including automatic 429 retries; requestCount counts every sent attempt, including reads collapsed into readsSummary (but not its cached ones). Requests rejected before sending (invalid input, blocked writes) do not count. An attempt beyond the budget is not sent and fails with "Execution exceeded maxRequests=N".

dryRun: true previews writes without sending them. Reads run normally, so the script can still make data-dependent decisions. Each POST, PUT, PATCH, or DELETE is not sent and returns a synthetic { ok: true, status: 0, dryRun: true, planned } response without data (lexware.json returns undefined). This also happens when writes are disabled or not allowlisted; planned.blocked then says why a real run would reject it. contentPath files are still read and hashed, so planned.multipart shows the exact bytes and sha256. The tool result adds dryRun: true and plannedWrites: every planned write in order, with method, path, query, and body (large bodies are shrunk). A script that needs a write's response, e.g. a new id, should branch with if (response.dryRun) …. Planned writes don't count against maxRequests; a dry run plans at most 100.

This server is read-only by default. POST, PUT, PATCH, and DELETE are blocked unless the server is started with LEXWARE_OFFICE_ALLOW_WRITES=true. Setting LEXWARE_OFFICE_READ_ONLY=true is a hard block that overrides ALLOW_WRITES. Check spec.info.writesEnabled to branch before attempting a write. LEXWARE_OFFICE_WRITE_ALLOW can further restrict writes to a list: spec.info.writePolicy.allow is then the only writes permitted ('METHOD /v1/template'; a '?finalize' suffix also allows finalize=true and finalizing bookkeeping vouchers, otherwise sales documents can only be created as drafts and vouchers only with voucherStatus unchecked). Writes outside it are rejected before sending.`;

const batching = `Every execute call starts a fresh sandbox; only state carries data to the next call. Split work that exceeds one call (2 requests/s, 30 s, maxRequests <= 50) into batches, keep the ids, a cursor and partial totals in state, and return only progress until the last batch. state is shared by all execute calls of this server: use a distinct key per task, run one batch of a task at a time, and delete the key when done.`;

const examples = `File upload example (bookkeeping Beleg). Never inline file bytes in code — pass the file's absolute path via contentPath (requires LEXWARE_OFFICE_UPLOAD_DIRS, see MultipartPart) and the host reads it from disk. uploadVoucherFile waits inside the call for Lexware's text recognition (up to 5 requests and about 15 s, so one waiting upload per call):

async () => {
  const { fileId, voucherId, extraction, voucher, warnings, sent } = await lexware.uploadVoucherFile({ contentPath: '/absolute/path/to/receipt.pdf' });
  return { fileId, voucherId, extraction, status: voucher?.voucherStatus, voucherNumber: voucher?.voucherNumber, warnings, sent };
}

Batched fan-out across calls (input tax of each purchase invoice needs one detail GET). Call 1 stores the ids and a cursor:

async () => {
  const rows = await lexware.paginate({ path: '/v1/voucherlist', query: { voucherType: 'purchaseinvoice', voucherStatus: 'open,paid,paidoff,transferred,sepadebit', voucherDateFrom: '2026-01-01', voucherDateTo: '2026-03-31', size: 250 } });
  await state.set('q1-input-tax', { ids: rows.map(row => row.id), cursor: 0, taxCents: 0 });
  return { vouchers: rows.length };
}

Later calls (maxRequests: 25) process the next batch and accumulate; the last one returns the summary:

async () => {
  const job = await state.get('q1-input-tax');
  if (job === undefined) throw new Error('No job stored (expired or server restarted): run the first call again');
  for (const id of job.ids.slice(job.cursor, job.cursor + 20)) {
    const voucher = await lexware.json({ path: \`/v1/vouchers/\${id}\` });
    job.taxCents += lexware.requireMoney(voucher, 'totalTaxAmount');
    job.cursor += 1;
    await state.set('q1-input-tax', job); // keeps the progress if the call times out
  }
  if (job.cursor < job.ids.length) return { done: job.cursor, of: job.ids.length };
  await state.delete('q1-input-tax');
  return { vouchers: job.ids.length, inputTax: lexware.formatMoney(job.taxCents) };
}`;

// spec.sdk. The cache is only described when on, so a server started with LEXWARE_OFFICE_CACHE=off doesn't promise cache hits.
export const sdkReference = ({ cacheEnabled }: { cacheEnabled: boolean }): Record<string, string> => ({
	lexware: lexwareSdkDeclaration,
	state: `${stateDeclaration}\n\n${batching}`,
	behavior: cacheEnabled ? `${behavior}\n\n${cacheNote}` : behavior,
	examples,
});
