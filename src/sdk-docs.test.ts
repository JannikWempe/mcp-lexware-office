import assert from 'node:assert/strict';
import test from 'node:test';

import { AccountProfile } from './account.js';
import { CodeMode } from './code-mode.js';
import { LexwareApiClient } from './lexware-client.js';
import { createLexwareSdk } from './lexware-sandbox-sdk.js';
import { ResponseCache } from './response-cache.js';
import { executeDescription, sdkReference } from './sdk-docs.js';

const reference = sdkReference({ cacheEnabled: true });

test('the execute description names every lexware helper and every spec.sdk topic', () => {
	for (const helper of Object.keys(createLexwareSdk(async () => '{}'))) {
		assert.match(executeDescription, new RegExp(`\\b${helper}\\(`), helper);
	}
	for (const topic of Object.keys(reference)) assert.ok(executeDescription.includes(`spec.sdk.${topic}`), topic);
});

test('spec.sdk covers types, request log, budget and dry runs, and the cache only when it is on', () => {
	assert.match(reference.lexware, /multipart\?: MultipartPart\[\]/);
	assert.match(reference.behavior, /lexware\.request returns all HTTP responses/);
	assert.match(reference.behavior, /The tool result includes requests/);
	assert.match(reference.behavior, /maxRequests bounds the HTTP attempts actually sent to Lexware, including automatic 429 retries/);
	assert.match(reference.behavior, /GET \/v1\/posting-categories.* is cached across execute calls/);
	assert.doesNotMatch(sdkReference({ cacheEnabled: false }).behavior, /is cached across execute calls/);
});

test('search and execute return each spec.sdk topic whole', async () => {
	const client = new LexwareApiClient({ responseCache: new ResponseCache() });
	const codeMode = new CodeMode({ client, account: new AccountProfile(client) });
	for (const [topic, text] of Object.entries(reference)) {
		const code = `async () => spec.sdk.${topic}`;
		for (const { structuredContent } of [await codeMode.search(code), await codeMode.execute(code, { maxRequests: 1 })]) {
			assert.equal((structuredContent as { result?: unknown }).result, text, topic);
		}
	}
});
