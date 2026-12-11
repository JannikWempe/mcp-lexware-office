import { delimiter } from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';

import { loadConfig } from './config.js';

test('writes are disabled by default', () => {
	assert.equal(loadConfig({}).writesEnabled, false);
});

test('only ALLOW_WRITES=true enables writes', () => {
	assert.equal(loadConfig({ LEXWARE_OFFICE_ALLOW_WRITES: 'true' }).writesEnabled, true);
	for (const value of ['false', '1', 'TRUE', '']) {
		assert.equal(loadConfig({ LEXWARE_OFFICE_ALLOW_WRITES: value }).writesEnabled, false, `ALLOW_WRITES=${value}`);
	}
});

test('READ_ONLY=true overrides ALLOW_WRITES=true', () => {
	assert.equal(loadConfig({ LEXWARE_OFFICE_READ_ONLY: 'true', LEXWARE_OFFICE_ALLOW_WRITES: 'true' }).writesEnabled, false);
	assert.equal(loadConfig({ LEXWARE_OFFICE_READ_ONLY: 'false', LEXWARE_OFFICE_ALLOW_WRITES: 'true' }).writesEnabled, true);
});

test('READ_ONLY fails closed: any value but empty or false blocks writes', () => {
	for (const value of ['TRUE', ' true', '1', 'yes', 'on']) {
		assert.equal(loadConfig({ LEXWARE_OFFICE_READ_ONLY: value, LEXWARE_OFFICE_ALLOW_WRITES: 'true' }).writesEnabled, false, `READ_ONLY=${value}`);
	}
	for (const value of ['', '  ', 'FALSE', ' false ']) {
		assert.equal(loadConfig({ LEXWARE_OFFICE_READ_ONLY: value, LEXWARE_OFFICE_ALLOW_WRITES: 'true' }).writesEnabled, true, `READ_ONLY=${JSON.stringify(value)}`);
	}
});

test('UPLOAD_DIRS is split on the path delimiter, trimmed, and empty entries dropped', () => {
	assert.deepEqual(loadConfig({}).uploadDirs, []);
	assert.deepEqual(loadConfig({ LEXWARE_OFFICE_UPLOAD_DIRS: '' }).uploadDirs, []);
	assert.deepEqual(loadConfig({ LEXWARE_OFFICE_UPLOAD_DIRS: [' /data ', '', '  ', '/tmp/belege'].join(delimiter) }).uploadDirs, ['/data', '/tmp/belege']);
});

test('API key and base URL are passed through, undefined when unset', () => {
	assert.deepEqual(loadConfig({ LEXWARE_OFFICE_API_KEY: 'key', LEXWARE_OFFICE_API_BASE_URL: 'https://example.test' }), {
		apiKey: 'key',
		baseUrl: 'https://example.test',
		extraHeaders: undefined,
		accountLabel: undefined,
		uploadDirs: [],
		writesEnabled: false,
		writeAllow: undefined,
		cacheEnabled: true,
	});
	const empty = loadConfig({});
	assert.equal(empty.apiKey, undefined);
	assert.equal(empty.baseUrl, undefined);
});

test('an empty base URL falls back to the default, an invalid one fails at startup', () => {
	for (const value of ['', '  ']) {
		assert.equal(loadConfig({ LEXWARE_OFFICE_API_BASE_URL: value }).baseUrl, undefined, JSON.stringify(value));
	}
	assert.equal(loadConfig({ LEXWARE_OFFICE_API_BASE_URL: ' https://proxy.test/lexware/ ' }).baseUrl, 'https://proxy.test/lexware/');
	for (const value of ['api.lexware.io', 'ftp://example.test']) {
		assert.throws(() => loadConfig({ LEXWARE_OFFICE_API_BASE_URL: value }), /LEXWARE_OFFICE_API_BASE_URL .* is not an http\(s\) URL/, value);
	}
});

test('EXTRA_HEADERS is parsed from a JSON object, undefined when unset or empty', () => {
	for (const value of [undefined, '', '  ', '{}']) {
		assert.equal(loadConfig({ LEXWARE_OFFICE_EXTRA_HEADERS: value }).extraHeaders, undefined, JSON.stringify(value));
	}
	assert.deepEqual(loadConfig({ LEXWARE_OFFICE_EXTRA_HEADERS: ' {"X-Proxy-Route": "lexware-a", "x-tenant": "", "X-Note": "Grüße a\\tb"} ' }).extraHeaders, {
		'X-Proxy-Route': 'lexware-a',
		'x-tenant': '',
		'X-Note': 'Grüße a\tb',
	});
});

test('an invalid EXTRA_HEADERS fails at startup without echoing values', () => {
	const cases: Array<[string, RegExp]> = [
		['X-Proxy-Route: a', /is not valid JSON/],
		['["X-Proxy-Route", "a"]', /is not a JSON object/],
		['"X-Proxy-Route"', /is not a JSON object/],
		['null', /is not a JSON object/],
		['{"X-Ok": "a", "Authorization: Bearer secret-value": "a"}', /entry 2 has an invalid header name/],
		['{"": "a"}', /entry 1 has an invalid header name/],
		['{"__proto__": "a"}', /entry 1 has an invalid header name/],
		['{"X-Count": 1}', /value for "x-count" is not a string/],
		['{"X-Proxy-Route": "a", "x-proxy-route": "b"}', /sets "x-proxy-route" more than once/],
	];
	for (const value of ['a\r\nX-Injected: secret-value', 'secret-value\u0001', 'secret-value\u0000', 'secret-value €', ' secret-value', 'secret-value\t']) {
		cases.push([JSON.stringify({ 'X-Proxy-Route': value }), /value for "x-proxy-route" has surrounding whitespace or a character not allowed/]);
	}
	for (const header of ['Authorization', 'accept', 'Content-Type', 'User-Agent', 'Host', 'content-length', 'Connection', 'Transfer-Encoding', 'Keep-Alive', 'Upgrade', 'Expect', 'TE', 'Trailer', 'Proxy-Connection']) {
		cases.push([JSON.stringify({ [header]: 'secret-value' }), new RegExp(`must not set "${header.toLowerCase()}"`)]);
	}
	for (const [value, expected] of cases) {
		assert.throws(() => loadConfig({ LEXWARE_OFFICE_EXTRA_HEADERS: value }), (error: Error) => {
			assert.match(error.message, /^LEXWARE_OFFICE_EXTRA_HEADERS /);
			assert.match(error.message, expected);
			assert.doesNotMatch(error.message, /secret-value/);
			return true;
		}, value);
	}
});

test('ACCOUNT_LABEL is passed through, undefined when unset', () => {
	assert.equal(loadConfig({}).accountLabel, undefined);
	assert.equal(loadConfig({ LEXWARE_OFFICE_ACCOUNT_LABEL: 'Firma A' }).accountLabel, 'Firma A');
});

test('WRITE_ALLOW is undefined when unset and parsed into catalog rules when set', () => {
	assert.equal(loadConfig({}).writeAllow, undefined);
	assert.deepEqual(loadConfig({ LEXWARE_OFFICE_WRITE_ALLOW: 'POST /v1/files, uploadFileToVoucher\nput /v1/vouchers/{voucherId}' }).writeAllow, [
		{ operationId: 'uploadFile', method: 'POST', pathTemplate: '/v1/files', finalize: false },
		{ operationId: 'uploadFileToVoucher', method: 'POST', pathTemplate: '/v1/vouchers/{id}/files', finalize: false },
		{ operationId: 'updateVoucher', method: 'PUT', pathTemplate: '/v1/vouchers/{id}', finalize: false },
	]);
});

test('the response cache is on unless CACHE=off', () => {
	assert.equal(loadConfig({}).cacheEnabled, true);
	assert.equal(loadConfig({ LEXWARE_OFFICE_CACHE: 'off' }).cacheEnabled, false);
	for (const value of ['on', 'true', '', 'OFF']) {
		assert.equal(loadConfig({ LEXWARE_OFFICE_CACHE: value }).cacheEnabled, true, `CACHE=${value}`);
	}
});

test('WRITE_ALLOW fails fast on entries that are not cataloged writes', () => {
	for (const value of ['', ' , ', 'POST /v1/nope', 'GET /v1/contacts', 'listContacts', 'uploadfile', 'POST /v1/files?finalize']) {
		assert.throws(() => loadConfig({ LEXWARE_OFFICE_WRITE_ALLOW: value }), /LEXWARE_OFFICE_WRITE_ALLOW/, `WRITE_ALLOW=${JSON.stringify(value)}`);
	}
});
