import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';

import { LexwareApiClient, type LexwareClientOptions } from './lexware-client.js';
import { lexwareSpec } from './lexware-spec.js';
import { truncateText } from './truncate.js';
import { parseWriteAllow } from './write-policy.js';

interface FetchCall {
	input: RequestInfo | URL;
	init?: RequestInit;
}

const responseFor = (status: number, body: BodyInit | null, headers: HeadersInit = {}, statusText = '') => new Response(body, {
	status,
	statusText,
	headers,
});

const clientWithCalls = (handler: (input: RequestInfo | URL, init?: RequestInit) => Response | Promise<Response>, options: LexwareClientOptions = {}) => {
	const calls: FetchCall[] = [];
	const client = new LexwareApiClient({
		apiKey: 'test-key',
		baseUrl: 'https://example.test',
		rateLimitIntervalMs: 0,
		...options,
		fetchImpl: async (input, init) => {
			calls.push({ input, init });
			return handler(input, init);
		},
	});
	return { client, calls };
};

const writableClientWithCalls: typeof clientWithCalls = (handler, options = {}) => clientWithCalls(handler, { writesEnabled: true, ...options });

test('unknown relative /v1 paths are allowed and return request metadata without operation metadata', async () => {
	const { client, calls } = clientWithCalls(async () => responseFor(200, JSON.stringify({ ok: true }), { 'content-type': 'application/json' }, 'OK'));

	const response = await client.request({ path: '/v1/not-in-catalog?from=url', query: { q: 'search', repeated: [1, 2] } });

	assert.equal(response.ok, true);
	assert.equal(response.status, 200);
	assert.equal(response.operation, undefined);
	assert.deepEqual(response.request, {
		method: 'GET',
		path: '/v1/not-in-catalog',
		query: { from: ['url'], q: ['search'], repeated: ['1', '2'] },
	});
	assert.equal(String(calls[0]?.input), 'https://example.test/v1/not-in-catalog?from=url&q=search&repeated=1&repeated=2');
});

test('catalog matches include operation metadata but unknown query parameters no longer block execution', async () => {
	const { client } = clientWithCalls(async () => responseFor(200, JSON.stringify([]), { 'content-type': 'application/json' }, 'OK'));

	const response = await client.request({ path: '/v1/countries', query: { undocumented: true } });

	assert.equal(response.operation?.operationId, 'listCountries');
	assert.deepEqual(response.request.query, { undocumented: ['true'] });
});

test('absolute URLs, protocol-relative URLs, and /v1 escapes are rejected before fetch', async () => {
	const { client, calls } = clientWithCalls(async () => responseFor(200, '{}'));

	await assert.rejects(() => client.request({ path: 'https://evil.test/v1/countries' }), /path must start with \/|relative/);
	await assert.rejects(() => client.request({ path: '//evil.test/v1/countries' }), /relative to the Lexware API host/);
	await assert.rejects(() => client.request({ path: '/v1/../admin' }), /must resolve to \/v1\//);
	assert.equal(calls.length, 0);
});

test('client blocks writes by default and when writesEnabled is false, without fetching', async () => {
	for (const options of [{}, { writesEnabled: false }]) {
		const { client, calls } = clientWithCalls(async () => responseFor(204, null, {}, 'No Content'), options);

		await assert.rejects(() => client.request({ method: 'PATCH', path: '/v1/custom-resource/123', body: { archived: true } }), /writes are disabled by default.*LEXWARE_OFFICE_ALLOW_WRITES=true.*LEXWARE_OFFICE_READ_ONLY=true/);
		await assert.rejects(() => client.request({ method: 'POST', path: '/v1/contacts', body: {} }), /writes are disabled by default/);
		assert.equal(calls.length, 0);
	}
});

test('client sends writes when writesEnabled is true', async () => {
	const { client, calls } = writableClientWithCalls(async () => responseFor(204, null, {}, 'No Content'));

	const response = await client.request({ method: 'PATCH', path: '/v1/custom-resource/123', body: { archived: true } });
	assert.equal(response.status, 204);
	assert.equal(calls[0]?.init?.method, 'PATCH');
});

test('with a write allowlist, only listed writes are sent; reads are unaffected', async () => {
	const { client, calls } = writableClientWithCalls(async () => responseFor(200, '{}', { 'content-type': 'application/json' }), {
		writeAllow: parseWriteAllow('PUT /v1/vouchers/{id}, POST /v1/invoices'),
	});

	assert.equal((await client.request({ method: 'PUT', path: '/v1/vouchers/abc', body: { files: [] } })).status, 200);
	assert.equal((await client.request({ method: 'POST', path: '/v1/invoices', query: { finalize: false }, body: {} })).status, 200);
	assert.equal((await client.request({ path: '/v1/contacts' })).status, 200);
	assert.equal(calls.length, 3);

	await assert.rejects(() => client.request({ method: 'POST', path: '/v1/contacts', body: {} }), /POST \/v1\/contacts is blocked: not in LEXWARE_OFFICE_WRITE_ALLOW\. Allowed: PUT \/v1\/vouchers\/\{id\}, POST \/v1\/invoices\./);
	await assert.rejects(() => client.request({ method: 'DELETE', path: '/v1/vouchers/abc' }), /not in LEXWARE_OFFICE_WRITE_ALLOW/);
	await assert.rejects(() => client.request({ method: 'PATCH', path: '/v1/custom-resource/123', body: {} }), /not in LEXWARE_OFFICE_WRITE_ALLOW/);
	await assert.rejects(() => client.request({ method: 'POST', path: '/v1/invoices', query: { finalize: true }, body: {} }), /finalize=true is blocked/);
	await assert.rejects(() => client.request({ method: 'POST', path: '/v1/invoices?finalize=true', body: {} }), /finalize=true is blocked/);
	assert.equal(calls.length, 3);
});

test('a voucher PUT without a files array is never sent, with or without an allowlist', async () => {
	for (const options of [{}, { writeAllow: parseWriteAllow('updateVoucher?finalize, updateContact') }]) {
		const { client, calls } = writableClientWithCalls(async () => responseFor(200, '{}', { 'content-type': 'application/json' }), options);
		const put = (extra: object) => client.request({ method: 'PUT', path: '/v1/vouchers/abc', ...extra });

		for (const extra of [{}, { body: { version: 1 } }, { body: { files: null } }, { body: '{"version":1}', rawBody: true }, { bodyBase64: 'e30=' }, { body: '{"files":["f-1"]}' }]) {
			await assert.rejects(() => put(extra), /is not a JSON object with a files array, so Lexware would permanently delete.*lexware\.updateVoucher/, JSON.stringify(extra));
		}
		assert.equal(calls.length, 0);

		await put({ body: { version: 1, files: ['f-1'] } });
		await put({ body: { version: 1, files: [] } });
		await put({ body: '{"files":["f-1"]}', rawBody: true, contentType: 'application/json' });
		await client.request({ method: 'PUT', path: '/v1/contacts/abc', body: { version: 1 } });
		assert.equal(calls.length, 4);
	}
});

test('the voucher files guard also covers paths a server might normalize to /v1/vouchers/{id}', async () => {
	const { client, calls } = writableClientWithCalls(async () => responseFor(200, '{}', { 'content-type': 'application/json' }));

	for (const path of ['/v1/vouchers/abc/', '/v1/%76ouchers/abc', '/v1//vouchers/abc', '/v1/Vouchers/abc', '/v1/vouchers/abc;x=1', '/v1/vouchers/abc;x=a%2Fb', '/v1/vouchers%2Fabc', '/v1/vouchers%5Cabc']) {
		await assert.rejects(() => client.request({ method: 'PUT', path, body: { version: 1 } }), /files array/, path);
	}
	assert.equal(calls.length, 0);

	await client.request({ method: 'PUT', path: '/v1/vouchers/abc/custom', body: {} });
	assert.equal(calls.length, 1);
});

test('a dry run flags a voucher PUT without a files array as blocked', async () => {
	const { client, calls } = writableClientWithCalls(async () => responseFor(200, '{}'));

	const response = await client.request({ method: 'PUT', path: '/v1/vouchers/abc', body: { version: 1 } }, { dryRun: true });

	assert.match(response.planned?.blocked ?? '', /is not a JSON object with a files array/);

	const readOnly = clientWithCalls(async () => responseFor(200, '{}'));
	const blocked = (await readOnly.client.request({ method: 'PUT', path: '/v1/vouchers/abc', body: { version: 1 } }, { dryRun: true })).planned?.blocked ?? '';
	assert.match(blocked, /writes are disabled by default.*is not a JSON object with a files array/);
	assert.equal(calls.length, 0);
});

test('writePolicy reports the allowlist, or all when none is set', () => {
	assert.deepEqual(new LexwareApiClient({ writesEnabled: true }).writePolicy, { enabled: true, allow: 'all' });
	assert.deepEqual(new LexwareApiClient({}).writePolicy, { enabled: false, allow: 'all' });
	assert.deepEqual(new LexwareApiClient({ writesEnabled: true, writeAllow: parseWriteAllow('uploadFile, createInvoice?finalize') }).writePolicy, {
		enabled: true,
		allow: ['POST /v1/files', 'POST /v1/invoices?finalize'],
	});
});

test('writes stay blocked when writes are disabled, even if allowlisted', async () => {
	const { client, calls } = clientWithCalls(async () => responseFor(200, '{}'), { writeAllow: parseWriteAllow('POST /v1/contacts') });

	await assert.rejects(() => client.request({ method: 'POST', path: '/v1/contacts', body: {} }), /writes are disabled by default/);
	assert.equal(calls.length, 0);
});

test('JSON, custom content type, and raw body serialization are supported', async () => {
	const { client, calls } = writableClientWithCalls(async () => responseFor(200, JSON.stringify({ received: true }), { 'content-type': 'application/json' }, 'OK'));

	await client.request({ method: 'POST', path: '/v1/contacts', contentType: 'application/vnd.lexware+json', body: { name: 'Ada' } });
	assert.equal((calls[0]?.init?.headers as Record<string, string>)['Content-Type'], 'application/vnd.lexware+json');
	assert.equal(calls[0]?.init?.body, JSON.stringify({ name: 'Ada' }));

	const multipart = '--boundary\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\n\r\nhello\r\n--boundary\r\nContent-Disposition: form-data; name="type"\r\n\r\nvoucher\r\n--boundary--\r\n';
	await client.request({ method: 'POST', path: '/v1/files', contentType: 'multipart/form-data; boundary=boundary', rawBody: true, body: multipart });
	assert.equal((calls[1]?.init?.headers as Record<string, string>)['Content-Type'], 'multipart/form-data; boundary=boundary');
	assert.equal(calls[1]?.init?.body, multipart);
	// type=voucher must be a multipart form field, not a query parameter
	assert.match(calls[1]?.init?.body as string, /Content-Disposition: form-data; name="file"; filename="[^"]+"/);
	assert.match(calls[1]?.init?.body as string, /Content-Disposition: form-data; name="type"/);
	assert.match(calls[1]?.init?.body as string, /\r\nvoucher\r\n/);
});

test('bodyBase64 is decoded to binary Buffer and sent with correct Content-Type', async () => {
	const receivedBodies: BodyInit[] = [];
	const { client } = writableClientWithCalls(async (_input, init) => {
		if (init?.body !== undefined) receivedBodies.push(init.body as BodyInit);
		return responseFor(200, JSON.stringify({ ok: true }), { 'content-type': 'application/json' }, 'OK');
	});

	// 3 bytes: 0x01 0x02 0x03 → base64 "AQID"
	await client.request({
		method: 'POST',
		path: '/v1/not-in-catalog',
		bodyBase64: 'AQID',
		contentType: 'application/pdf',
	});

	assert.equal(receivedBodies.length, 1);
	assert.ok(receivedBodies[0] instanceof Buffer, 'body must be a Buffer, not a string');
	assert.deepEqual(Array.from(receivedBodies[0] as Buffer), [0x01, 0x02, 0x03]);
});

test('bodyBase64 defaults Content-Type to application/octet-stream when not specified', async () => {
	const { client, calls } = writableClientWithCalls(async () => responseFor(200, JSON.stringify({ ok: true }), { 'content-type': 'application/json' }, 'OK'));

	await client.request({ method: 'POST', path: '/v1/not-in-catalog', bodyBase64: 'AQID' });

	assert.equal((calls[0]?.init?.headers as Record<string, string>)['Content-Type'], 'application/octet-stream');
});

test('multipart with contentBase64 decodes binary part to Blob in FormData', async () => {
	const receivedBodies: BodyInit[] = [];
	const { client } = writableClientWithCalls(async (_input, init) => {
		if (init?.body !== undefined) receivedBodies.push(init.body as BodyInit);
		return responseFor(200, JSON.stringify({ id: 'file-id' }), { 'content-type': 'application/json' }, 'OK');
	});

	// 3 bytes: 0x01 0x02 0x03 → base64 "AQID"
	await client.request({
		method: 'POST',
		path: '/v1/files',
		multipart: [
			{ name: 'file', filename: 'receipt.pdf', contentType: 'application/pdf', contentBase64: 'AQID' },
			{ name: 'type', value: 'voucher' },
		],
	});

	assert.equal(receivedBodies.length, 1);
	assert.ok(receivedBodies[0] instanceof FormData, 'body must be FormData for multipart uploads');

	const formData = receivedBodies[0] as FormData;
	const fileEntry = formData.get('file');
	const typeEntry = formData.get('type');

	assert.ok(fileEntry instanceof Blob, 'binary multipart part must be a Blob');
	assert.equal((fileEntry as Blob).type, 'application/pdf');
	assert.equal(typeEntry, 'voucher');

	const fileBytes = new Uint8Array(await (fileEntry as Blob).arrayBuffer());
	assert.deepEqual(Array.from(fileBytes), [0x01, 0x02, 0x03]);
});

test('multipart with only string value parts sends FormData without binary blobs', async () => {
	const receivedBodies: BodyInit[] = [];
	const { client } = writableClientWithCalls(async (_input, init) => {
		if (init?.body !== undefined) receivedBodies.push(init.body as BodyInit);
		return responseFor(200, JSON.stringify({ id: 'file-id' }), { 'content-type': 'application/json' }, 'OK');
	});

	await client.request({
		method: 'POST',
		path: '/v1/files',
		multipart: [
			{ name: 'type', value: 'voucher' },
			{ name: 'note', value: 'test upload' },
		],
	});

	assert.equal(receivedBodies.length, 1);
	assert.ok(receivedBodies[0] instanceof FormData, 'body must be FormData');
	const formData = receivedBodies[0] as FormData;
	assert.equal(formData.get('type'), 'voucher');
	assert.equal(formData.get('note'), 'test upload');
});

test('bodyBase64 and body/multipart are mutually exclusive', async () => {
	const { client } = writableClientWithCalls(async () => responseFor(200, '{}'));

	await assert.rejects(
		() => client.request({ method: 'POST', path: '/v1/files', bodyBase64: 'AQID', body: { x: 1 } }),
		/At most one of body, bodyBase64, or multipart may be set/,
	);
	await assert.rejects(
		() => client.request({ method: 'POST', path: '/v1/files', bodyBase64: 'AQID', multipart: [{ name: 'type', value: 'voucher' }] }),
		/At most one of body, bodyBase64, or multipart may be set/,
	);
});

test('invalid base64 in bodyBase64 or contentBase64 is rejected before fetch', async () => {
	const { client, calls } = writableClientWithCalls(async () => responseFor(200, '{}'));

	await assert.rejects(
		() => client.request({ method: 'POST', path: '/v1/files', bodyBase64: 'not!valid@base64#' }),
		/bodyBase64 must be a valid base64/,
	);
	await assert.rejects(
		() => client.request({ method: 'POST', path: '/v1/files', multipart: [{ name: 'file', filename: 'f.pdf', contentBase64: '!!!' }] }),
		/contentBase64 must be a valid base64/,
	);
	assert.equal(calls.length, 0);
});

test('multipart with contentPath reads the file host-side and echoes sent bytes/sha256', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'lexware-upload-'));
	try {
		const fileBytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x01, 0x02, 0x03]); // "%PDF" + binary
		const filePath = join(dir, 'receipt beleg.pdf');
		await writeFile(filePath, fileBytes);

		const receivedBodies: BodyInit[] = [];
		const { client } = writableClientWithCalls(async (_input, init) => {
			if (init?.body !== undefined) receivedBodies.push(init.body as BodyInit);
			return responseFor(200, JSON.stringify({ id: 'file-id' }), { 'content-type': 'application/json' }, 'OK');
		}, { uploadDirs: [dir] });

		const response = await client.request({
			method: 'POST',
			path: '/v1/files',
			multipart: [
				{ name: 'file', contentType: 'application/pdf', contentPath: filePath },
				{ name: 'type', value: 'voucher' },
			],
		});

		assert.ok(receivedBodies[0] instanceof FormData, 'body must be FormData');
		const formData = receivedBodies[0] as FormData;
		const fileEntry = formData.get('file');
		assert.ok(fileEntry instanceof File, 'contentPath part must be a file Blob');
		assert.equal((fileEntry as File).name, basename(filePath), 'filename defaults to the contentPath basename');
		assert.equal((fileEntry as Blob).type, 'application/pdf');
		assert.deepEqual(new Uint8Array(await (fileEntry as Blob).arrayBuffer()), new Uint8Array(fileBytes));
		assert.equal(formData.get('type'), 'voucher');

		const expectedSha = createHash('sha256').update(fileBytes).digest('hex');
		assert.deepEqual(response.sent, {
			bytes: fileBytes.length,
			parts: [{ name: 'file', filename: basename(filePath), bytes: fileBytes.length, sha256: expectedSha }],
		});
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test('contentPath validation: relative paths, missing files, and mode conflicts are rejected before fetch', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'lexware-upload-'));
	try {
		const { client, calls } = writableClientWithCalls(async () => responseFor(200, '{}'), { uploadDirs: [dir] });

		await assert.rejects(
			() => client.request({ method: 'POST', path: '/v1/files', multipart: [{ name: 'file', contentPath: 'relative/receipt.pdf' }, { name: 'type', value: 'voucher' }] }),
			/contentPath must be an absolute path/,
		);
		await assert.rejects(
			() => client.request({ method: 'POST', path: '/v1/files', multipart: [{ name: 'file', contentPath: join(dir, 'not-a-real-file.pdf') }, { name: 'type', value: 'voucher' }] }),
			/contentPath not found or not readable/,
		);
		await assert.rejects(
			() => client.request({ method: 'POST', path: '/v1/files', multipart: [{ name: 'file', contentPath: '/tmp/a.pdf', contentBase64: 'AQID' }] }),
			/exactly one of value, contentBase64, or contentPath/,
		);
		assert.equal(calls.length, 0);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test('multipart endpoints reject body/bodyBase64 without an explicit multipart contentType', async () => {
	const { client, calls } = writableClientWithCalls(async () => responseFor(200, '{}'));

	await assert.rejects(
		() => client.request({ method: 'POST', path: '/v1/files', body: { type: 'voucher' } }),
		/expects multipart\/form-data\. Use the multipart request field/,
	);
	await assert.rejects(
		() => client.request({ method: 'POST', path: '/v1/files', bodyBase64: 'AQID', contentType: 'application/pdf' }),
		/expects multipart\/form-data/,
	);
	assert.equal(calls.length, 0);
});

test('bodyBase64 responses echo sent bytes and sha256', async () => {
	const { client } = writableClientWithCalls(async () => responseFor(200, JSON.stringify({ ok: true }), { 'content-type': 'application/json' }, 'OK'));

	const response = await client.request({ method: 'POST', path: '/v1/not-in-catalog', bodyBase64: 'AQID', contentType: 'application/pdf' });

	const expectedSha = createHash('sha256').update(Buffer.from([0x01, 0x02, 0x03])).digest('hex');
	assert.deepEqual(response.sent, { bytes: 3, sha256: expectedSha });
});

test('large JSON responses stay parsed so execute code can summarize them', async () => {
	const rows = Array.from({ length: 5 }, (_, index) => ({ countryCode: `C${index}`, countryNameEN: 'x'.repeat(50) }));
	const client = new LexwareApiClient({
		apiKey: 'test-key',
		baseUrl: 'https://example.test',
		rateLimitIntervalMs: 0,
		maxResponseChars: 10,
		fetchImpl: async () => responseFor(200, JSON.stringify(rows), { 'content-type': 'application/json' }, 'OK'),
	});

	const response = await client.request({ path: '/v1/countries' });

	assert.deepEqual(response.data, rows);
	assert.equal(response.text, undefined);
	assert.equal(response.truncated, undefined);
});

test('text, binary metadata, and truncation recovery guidance are returned compactly', async () => {
	const textClient = clientWithCalls(async () => responseFor(200, 'plain text', { 'content-type': 'text/plain' }, 'OK')).client;
	const text = await textClient.request({ path: '/v1/custom-text', accept: 'text/plain' });
	assert.equal(text.text, 'plain text');

	const binaryClient = clientWithCalls(async () => responseFor(200, new Uint8Array([1, 2, 3]), { 'content-type': 'application/pdf', 'content-length': '3' }, 'OK')).client;
	const binary = await binaryClient.request({ path: '/v1/files/file-id', accept: 'application/pdf' });
	assert.deepEqual(binary.data, { binary: true, contentType: 'application/pdf', bytes: 3, bytesSource: 'content-length', omitted: true });

	const defaultAcceptBinaryClient = clientWithCalls(async () => responseFor(200, new Uint8Array([1, 2, 3]), { 'content-type': 'application/pdf', 'content-length': '3' }, 'OK')).client;
	const defaultAcceptBinary = await defaultAcceptBinaryClient.request({ path: '/v1/files/file-id' });
	assert.deepEqual(defaultAcceptBinary.data, { binary: true, contentType: 'application/pdf', bytes: 3, bytesSource: 'content-length', omitted: true });

	const truncated = truncateText('x'.repeat(50), { maxChars: 10 });
	assert.match(truncated, /truncated 40 characters/);
	assert.match(truncated, /Recovery: use a more specific search query/);
});

test('search catalog exposes domain index and operation capability flags', () => {
	assert.ok(lexwareSpec.info.domainIndex.contacts);
	assert.deepEqual(lexwareSpec.info.domainIndex['payment-conditions'].endpoints, [{ method: 'GET', path: '/v1/payment-conditions' }]);
	assert.match(lexwareSpec.paths['/v1/payment-conditions']?.get?.summary ?? '', /payment terms/);
	assert.equal(lexwareSpec.paths['/v1/files']?.post?.capabilities?.multipart, true);
	assert.equal(lexwareSpec.paths['/v1/contacts']?.get?.capabilities?.paginated, true);
	assert.equal(lexwareSpec.paths['/v1/contacts']?.post?.capabilities?.write, true);
	assert.equal(lexwareSpec.paths['/v1/countries']?.get?.capabilities?.executable, true);
});
