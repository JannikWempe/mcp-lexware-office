import assert from 'node:assert/strict';
import test from 'node:test';

import { LexwareApiClient, type LexwareClientOptions } from './lexware-client.js';

type Sent = Record<string, string>;

const clientWith = (respond: (attempt: number) => Response | Promise<Response>, options: LexwareClientOptions = {}) => {
	const sent: Sent[] = [];
	const fetchImpl: typeof fetch = async (_input, init) => {
		sent.push({ ...(init?.headers as Sent) });
		return respond(sent.length);
	};
	const client = new LexwareApiClient({ apiKey: 'test-key', baseUrl: 'https://example.test', rateLimitIntervalMs: 0, fetchImpl, ...options });
	return { client, sent };
};

const ok = () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
const extraHeaders = { 'X-Proxy-Route': 'lexware-a' };

test('extra headers are sent with reads, JSON writes and multipart uploads', async () => {
	const { client, sent } = clientWith(ok, { extraHeaders, writesEnabled: true });
	await client.request({ path: '/v1/countries' });
	await client.request({ method: 'POST', path: '/v1/contacts', body: { version: 0 } });
	await client.request({ method: 'POST', path: '/v1/files', multipart: [{ name: 'file', filename: 'a.pdf', contentType: 'application/pdf', contentBase64: 'JVBERg==' }, { name: 'type', value: 'voucher' }] });

	assert.deepEqual(sent.map((headers) => headers['X-Proxy-Route']), ['lexware-a', 'lexware-a', 'lexware-a']);
	assert.equal(sent[1]!['Content-Type'], 'application/json');
});

test('extra headers are sent again on a retried GET', async () => {
	const { client, sent } = clientWith((attempt) => attempt === 1 ? new Response('{}', { status: 429, headers: { 'retry-after': '0' } }) : ok(), { extraHeaders });
	assert.equal((await client.request({ path: '/v1/countries' })).status, 200);

	assert.deepEqual(sent.map((headers) => headers['X-Proxy-Route']), ['lexware-a', 'lexware-a']);
});

test('without extra headers only the client headers are sent', async () => {
	const { client, sent } = clientWith(ok);
	await client.request({ path: '/v1/countries' });

	assert.deepEqual(Object.keys(sent[0]!).sort(), ['Accept', 'Authorization', 'User-Agent']);
});

test('the client headers win over extra headers with the same name in any case', async () => {
	const { client, sent } = clientWith(ok, {
		extraHeaders: { authorization: 'Bearer other', ACCEPT: 'text/plain', 'user-agent': 'other', 'content-type': 'text/plain', 'X-Kept': 'yes' },
		writesEnabled: true,
	});
	await client.request({ method: 'POST', path: '/v1/contacts', body: { version: 0 } });

	const { 'User-Agent': userAgent, ...rest } = sent[0]!;
	assert.match(userAgent!, /^mcp-lexware-office\//);
	assert.deepEqual(rest, { 'X-Kept': 'yes', Accept: 'application/json', Authorization: 'Bearer test-key', 'Content-Type': 'application/json' });
});

test('long extra header values are redacted from network errors, short ones are not', async () => {
	const fetchImpl: typeof fetch = async () => {
		throw new TypeError('connect failed: header x-token=secret-token-value x-route=eu');
	};
	const client = new LexwareApiClient({ apiKey: 'test-key', baseUrl: 'https://example.test', rateLimitIntervalMs: 0, fetchImpl, extraHeaders: { 'X-Token': 'secret-token-value', 'X-Route': 'eu' } });

	await assert.rejects(client.request({ path: '/v1/countries' }), (error: Error) => {
		assert.match(error.message, /x-token=\[redacted\] x-route=eu/);
		return true;
	});
});
