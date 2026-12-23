#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';

import { AccountProfile } from './account.js';
import { catalogLookupDeclaration } from './catalog-lookup.js';
import { CodeMode, LEXWARE_REQUEST_TIMEOUT_MS } from './code-mode.js';
import { loadConfig, type ServerConfig } from './config.js';
import { LexwareApiClient } from './lexware-client.js';
import { renderPrompt, workflowPrompts } from './prompts.js';
import { ResponseCache } from './response-cache.js';
import { executeDescription } from './sdk-docs.js';
import { loadWorkflowSkills } from './skills.js';
import { VERSION } from './version.js';

let config: ServerConfig;
try {
	config = loadConfig();
} catch (error) {
	// Misconfiguration (e.g. an unknown LEXWARE_OFFICE_WRITE_ALLOW entry) stops the server with a readable message.
	console.error(`Lexware Office MCP server: ${error instanceof Error ? error.message : String(error)}`);
	process.exit(1);
}
const client = new LexwareApiClient({
	apiKey: config.apiKey,
	baseUrl: config.baseUrl,
	extraHeaders: config.extraHeaders,
	uploadDirs: config.uploadDirs,
	writesEnabled: config.writesEnabled,
	writeAllow: config.writeAllow,
	requestTimeoutMs: LEXWARE_REQUEST_TIMEOUT_MS,
	responseCache: config.cacheEnabled ? new ResponseCache() : undefined,
});
const codeMode = new CodeMode({ client, account: new AccountProfile(client, { label: config.accountLabel }) });
const promptContext = { writesEnabled: config.writesEnabled, writeAllow: config.writeAllow };
// Rendered once: the write mode is fixed at startup.
const skillCatalog = await loadWorkflowSkills(promptContext);

/**
 * One McpServer per connection; serveStdio picks the protocol era (2025-era initialize or 2026-07-28 server/discover).
 * Instructions, tool descriptions, schemas and the prompt and skill lists are model-facing: server-stdio.test.ts pins them in
 * tools-list.snapshot.json, together with the spec.sdk reference (sdk-docs.ts); preview with `pnpm -s run smoke [--writes]`.
 */
function createServer(): McpServer {
	const server = new McpServer(
		{
			name: 'lexware-office',
			version: VERSION,
		},
		{
			instructions: `Lexware Office API via Code Mode: \`search\` explores a curated API catalog, \`execute\` runs a sandboxed JS workflow against the live API.
Always call \`search\` to discover endpoints, parameters, and workflows before \`execute\`; do not guess /v1 paths from memory. Start with find('…') and describe(method, path), and return only what you need — avoid returning whole spec sections such as spec.workflows.
Check spec.info.account to confirm which Lexware organization you are connected to (companyName, taxType, smallBusiness) before reading or writing.
The server is read-only unless started with LEXWARE_OFFICE_ALLOW_WRITES=true; check spec.info.writesEnabled before planning writes, and spec.info.writePolicy.allow for which writes are permitted.
Summarize, filter, and aggregate inside \`execute\` and return only what is needed — large results are truncated.`,
		},
	);

	server.registerTool(
		'search',
		{
			title: 'Search Lexware API catalog',
			description: `Search the curated Lexware Office API catalog by running a JavaScript async arrow function.

Use this before execute to discover endpoints, request shapes, response notes, workflows, and domain-specific caveats.

Available globals:

declare const spec: LexwareApiCatalog;
${catalogLookupDeclaration}

Start with find('…'): it ranks operations, workflows and spec.info semantics by your words (English or German, e.g. 'upload beleg', 'umsatz') and returns compact matches with a hint where to read more. Then read only the entries you need with describe(method, path) or the hint path. Return only what you need: avoid returning whole sections such as spec.workflows, spec.paths entries with all their tags, or several spec.info semantics at once — large results are truncated.

Useful starting points:
- spec.info.domainIndex: compact map from business domains to endpoint lists
- spec.info.account: the connected organization — { label?, organizationId, companyName, taxType, smallBusiness, distanceSalesPrinciple?, businessFeatures } or { label?, error } — check it to confirm which organization you are connected to; no need to call /v1/profile
- spec.info.writesEnabled: whether this server currently allows POST/PUT/PATCH/DELETE — check before planning writes
- spec.info.writePolicy: { enabled, allow } — allow is 'all' or the only permitted writes, e.g. ['POST /v1/files', 'PUT /v1/vouchers/{id}']
- spec.paths: path -> method -> operation catalog with params, requestBody, responses, examples, capabilities, docsUrl
- spec.sdk: reference for execute — .lexware (helper and type declarations), .state, .behavior (request log, budget, dry runs, writes), .examples; read the topic you need before using a helper
- spec.workflows: curated recipes for reporting, sales documents, files/uploads, and API quirks
- spec.info.voucherStatusSemantics and financeReportingSemantics: finance/status guidance for revenue/Umsatz/profit questions

Sandbox: no network, filesystem, process, fetch, imports, or API key. Return JSON-serializable data; console logs are captured.

Examples:

async () => find('upload beleg')

async () => describe('GET', '/v1/voucherlist')

async () => spec.workflows.fileHandling.steps

async () => Object.entries(spec.info.domainIndex)
  .filter(([name, domain]) => [name, ...domain.tags].some(value => value.toLowerCase().includes('contact')))
  .map(([name, domain]) => ({ name, ...domain }))`,
			inputSchema: z.object({
				code: z.string().describe('JavaScript async arrow function to search the Lexware API catalog'),
			}),
			annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
		},
		async ({ code }, ctx) => codeMode.search(code, { signal: ctx.mcpReq.signal }),
	);

	const writes = config.writesEnabled;

	server.registerTool(
		'execute',
		{
			title: 'Execute Lexware API workflow',
			description: executeDescription,
			inputSchema: z.object({
				code: z.string().describe('JavaScript async arrow function to execute a constrained Lexware API workflow'),
				maxRequests: z
					.number()
					.int()
					.min(1)
					.max(50)
					.optional()
					.default(10)
					.describe('Maximum number of HTTP attempts this execution may send to Lexware, including automatic 429 retries.'),
				dryRun: z
					.boolean()
					.optional()
					.default(false)
					.describe('Preview writes: run reads normally, but plan writes instead of sending them and list them in plannedWrites.'),
			}),
			annotations: { readOnlyHint: !writes, destructiveHint: writes, idempotentHint: false, openWorldHint: true },
		},
		async ({ code, maxRequests, dryRun }, ctx) => codeMode.execute(code, { maxRequests, dryRun, signal: ctx.mcpReq.signal }),
	);

	for (const prompt of workflowPrompts) {
		server.registerPrompt(
			prompt.name,
			{ title: prompt.title, description: prompt.description, argsSchema: prompt.argsSchema },
			(args) => ({
				messages: [{ role: 'user', content: { type: 'text', text: renderPrompt(prompt, args, promptContext) } }],
			}),
		);
	}
	skillCatalog.attach(server);

	return server;
}

serveStdio(createServer, {
	onerror: (error) => console.error('Lexware Office MCP server error:', error),
});
