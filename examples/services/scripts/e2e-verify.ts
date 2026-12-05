#!/usr/bin/env bun
/**
 * Finds the example's two Services through the Management API, then checks that each one holds
 * both live URLs in API_URL and WEB_URL, that web reaches api through API_URL, and that api wrote
 * a row through DATABASE_URL, to the table its release command created, and an object through the
 * UPLOADS_ variables.
 * Requires PRISMA_SERVICE_TOKEN; STACK_NAME overrides the app name.
 */

import { createManagementApiClient } from '@prisma/management-api-sdk';

const POLL_DEADLINE_MS = 180_000;
const POLL_INTERVAL_MS = 6_000;

const token = process.env['PRISMA_SERVICE_TOKEN'];
if (token === undefined || token.length === 0) {
  console.error('PRISMA_SERVICE_TOKEN is required');
  process.exit(1);
}
const stack = process.env['STACK_NAME'] ?? 'services';

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const client = createManagementApiClient({ token });

async function findProjectId(name: string): Promise<string | undefined> {
  let cursor: string | undefined;
  for (;;) {
    const { data: page, error } = await client.GET('/v1/projects', {
      params: { query: cursor === undefined ? {} : { cursor } },
    });
    if (error !== undefined || page === undefined) {
      fail(`GET /v1/projects failed: ${JSON.stringify(error)}`);
    }
    const match = page.data.find((p) => p.name === name);
    if (match !== undefined) return match.id;
    if (!page.pagination.hasMore || page.pagination.nextCursor === null) return undefined;
    cursor = page.pagination.nextCursor;
  }
}

const projectId = await findProjectId(stack);
if (projectId === undefined) fail(`No project named '${stack}' in the workspace.`);

const { data: apps, error } = await client.GET('/v1/apps', {
  params: { query: { projectId } },
});
if (error !== undefined || apps === undefined) {
  fail(`GET /v1/apps?projectId=${projectId} failed: ${JSON.stringify(error)}`);
}

function urlOf(entry: string): string {
  const domain = apps?.data.find((app) => app.logicalId === `${stack}.${entry}`)?.appEndpointDomain;
  if (domain === undefined || domain.length === 0) {
    fail(`Project ${projectId} has no '${stack}.${entry}' app with an endpoint domain.`);
  }
  return /^https?:\/\//.test(domain) ? domain.replace(/\/$/, '') : `https://${domain}`;
}

const expected = { API_URL: urlOf('api'), WEB_URL: urlOf('web') };
console.log(`api: ${expected.API_URL}\nweb: ${expected.WEB_URL}`);

interface Reply {
  readonly service: string;
  readonly urls: Readonly<Record<string, string | undefined>>;
  readonly api?: Reply;
  readonly data?: { readonly visits?: unknown; readonly object?: unknown };
  readonly error?: string;
}

function isReply(value: unknown): value is Reply {
  return (
    typeof value === 'object' &&
    value !== null &&
    'service' in value &&
    typeof value.service === 'string' &&
    'urls' in value &&
    typeof value.urls === 'object' &&
    value.urls !== null
  );
}

function checkUrls(reply: unknown, service: string): asserts reply is Reply {
  if (!isReply(reply)) fail(`${service} answered ${JSON.stringify(reply)}.`);
  if (reply.service !== service) fail(`${service} answered as ${JSON.stringify(reply.service)}.`);
  for (const [name, url] of Object.entries(expected)) {
    if (reply.urls[name]?.replace(/\/$/, '') !== url) {
      fail(`${service} reads ${name} as ${JSON.stringify(reply.urls[name])}, expected ${url}.`);
    }
  }
}

const deadline = Date.now() + POLL_DEADLINE_MS;
let lastError = '';
while (Date.now() < deadline) {
  try {
    const res = await fetch(expected.WEB_URL, { signal: AbortSignal.timeout(30_000) });
    if (res.ok) {
      const web: unknown = await res.json();
      checkUrls(web, 'web');
      if (web.api === undefined) fail('web did not reach api through API_URL.');
      checkUrls(web.api, 'api');
      const { data } = web.api;
      if (typeof data?.visits !== 'number' || data.visits < 1) {
        fail(`api wrote no row through DATABASE_URL: ${JSON.stringify(web.api)}.`);
      }
      if (data.object !== 'hello') {
        fail(`api read back ${JSON.stringify(data.object)} from the bucket, expected "hello".`);
      }
      console.log(
        'Both Services hold both URLs, web reached api through API_URL, and api wrote a row and an object.',
      );
      process.exit(0);
    }
    lastError = `GET ${expected.WEB_URL} returned ${res.status}`;
  } catch (err) {
    lastError = err instanceof Error ? err.message : String(err);
  }
  await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
}
console.error(`The Services never answered within the deadline. Last error: ${lastError}`);
process.exit(1);
