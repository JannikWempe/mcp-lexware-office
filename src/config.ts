import { delimiter } from 'node:path';

import { CLIENT_HEADERS } from './lexware-client.js';
import { parseWriteAllow, type WriteAllowRule } from './write-policy.js';

export interface ServerConfig {
	apiKey?: string;
	baseUrl?: string;
	// Sent with every API request, e.g. for a proxy in front of the API. The server's own headers can't be overridden.
	extraHeaders?: Record<string, string>;
	// Human label for this instance, shown in spec.info.account.
	accountLabel?: string;
	// Directories multipart contentPath may read from; empty disables contentPath.
	uploadDirs: string[];
	writesEnabled: boolean;
	// Writes allowed when writesEnabled; undefined allows every write.
	writeAllow?: WriteAllowRule[];
	// Cache reference-data GETs across execute calls; LEXWARE_OFFICE_CACHE=off disables it.
	cacheEnabled: boolean;
}

// The only place that reads the environment. Everything else gets these values injected.
export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
	return {
		apiKey: env.LEXWARE_OFFICE_API_KEY,
		baseUrl: parseBaseUrl(env.LEXWARE_OFFICE_API_BASE_URL),
		extraHeaders: parseExtraHeaders(env.LEXWARE_OFFICE_EXTRA_HEADERS),
		accountLabel: env.LEXWARE_OFFICE_ACCOUNT_LABEL,
		uploadDirs: (env.LEXWARE_OFFICE_UPLOAD_DIRS ?? '')
			.split(delimiter)
			.map((dir) => dir.trim())
			.filter((dir) => dir.length > 0),
		// Writes are blocked by default and require explicit opt-in; READ_ONLY is a hard block that wins over ALLOW_WRITES.
		// READ_ONLY fails closed: any value but empty or false (e.g. TRUE, 1, yes) blocks writes.
		writesEnabled: !isReadOnly(env.LEXWARE_OFFICE_READ_ONLY) && env.LEXWARE_OFFICE_ALLOW_WRITES === 'true',
		// Throws on entries that don't name a cataloged write, so a typo fails at startup instead of silently blocking.
		writeAllow: env.LEXWARE_OFFICE_WRITE_ALLOW !== undefined ? parseWriteAllow(env.LEXWARE_OFFICE_WRITE_ALLOW) : undefined,
		cacheEnabled: env.LEXWARE_OFFICE_CACHE !== 'off',
	};
}

// Empty means unset, so the client falls back to the default. Anything else must be an http(s) URL, checked at startup
// instead of failing every request with "Invalid URL".
function parseBaseUrl(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	if (trimmed === undefined || trimmed === '') return undefined;
	if (!URL.canParse(trimmed) || !['http:', 'https:'].includes(new URL(trimmed).protocol)) {
		throw new Error(`LEXWARE_OFFICE_API_BASE_URL "${value}" is not an http(s) URL. Unset it to use the default.`);
	}
	return trimmed;
}

// Headers the client sets itself, plus those fetch controls (it drops or rejects them) or that break HTTP framing.
const RESERVED_HEADERS = new Set([
	...CLIENT_HEADERS,
	'connection', 'content-length', 'expect', 'host', 'keep-alive', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade',
]);
// RFC 9110 field-name token.
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
// RFC 9110 field-value without surrounding whitespace (fetch would trim it): visible ASCII, Latin-1, inner spaces and tabs.
const HEADER_VALUE = /^(?:[\x21-\x7e\x80-\xff](?:[\t\x20-\x7e\x80-\xff]*[\x21-\x7e\x80-\xff])?)?$/;

// A JSON object of header names to string values. Empty means unset. Errors never echo names or values:
// a value may be a credential, and a mistyped name may contain one (e.g. "Authorization: Bearer …").
function parseExtraHeaders(value: string | undefined): Record<string, string> | undefined {
	const trimmed = value?.trim();
	if (trimmed === undefined || trimmed === '') return undefined;
	const fail = (reason: string): never => {
		throw new Error(`LEXWARE_OFFICE_EXTRA_HEADERS ${reason}. Expected a JSON object like {"X-Example": "value"}.`);
	};
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return fail('is not valid JSON');
	}
	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return fail('is not a JSON object');
	const entries = Object.entries(parsed);
	const seen = new Set<string>();
	for (const [index, [name, headerValue]] of entries.entries()) {
		const entry = `entry ${index + 1}`;
		const lower = name.toLowerCase();
		// fetch silently drops a "__proto__" header, so reject it instead of not sending it.
		if (!HEADER_NAME.test(name) || name === '__proto__') return fail(`${entry} has an invalid header name`);
		if (RESERVED_HEADERS.has(lower)) return fail(`must not set "${lower}", the server or fetch sets it`);
		if (seen.has(lower)) return fail(`sets "${lower}" more than once`);
		if (typeof headerValue !== 'string') return fail(`value for "${lower}" is not a string`);
		if (!HEADER_VALUE.test(headerValue)) {
			return fail(`value for "${lower}" has surrounding whitespace or a character not allowed in a header value`);
		}
		seen.add(lower);
	}
	return entries.length > 0 ? Object.fromEntries(entries as Array<[string, string]>) : undefined;
}

function isReadOnly(value: string | undefined): boolean {
	if (value === undefined) return false;
	const normalized = value.trim().toLowerCase();
	return normalized !== '' && normalized !== 'false';
}
