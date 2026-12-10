#!/usr/bin/env bun
/**
 * Finds the example's two Services through the Management API, then checks that each one holds
 * both live URLs in API_URL and WEB_URL, that web reaches api through API_URL, and that api wrote
 * a row through DATABASE_URL, to the table the database's migration created, wrote an object
 * through the UPLOADS_ variables, and read the declared variable GREETING.
 *
 * With ENVIRONMENT set to a preview environment, it checks that environment's Services, then that
 * the preview has its own database: the platform lists a separate database for its Branch, and
 * rows api writes in production are not counted in the preview.
 * Requires PRISMA_SERVICE_TOKEN and GREETING, the value set on the platform; STACK_NAME overrides
 * the app name.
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
const greeting = process.env['GREETING'];
if (greeting === undefined || greeting.length === 0) {
  console.error('GREETING is required');
  process.exit(1);
}
const environment = process.env['ENVIRONMENT'] || 'production';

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

const found = await findProjectId(stack);
if (found === undefined) fail(`No project named '${stack}' in the workspace.`);
const projectId: string = found;

const { data: branches, error: branchesError } = await client.GET(
  '/v1/projects/{projectId}/branches',
  { params: { path: { projectId } } },
);
if (branchesError !== undefined || branches === undefined) {
  fail(`GET /v1/projects/${projectId}/branches failed: ${JSON.stringify(branchesError)}`);
}

/** Production is the Project's default Branch; any other environment is the Branch with its name. */
function branchOf(name: string): string {
  const branch = branches?.data.find((b) =>
    name === 'production' ? b.isDefault : b.gitName === name,
  );
  if (branch === undefined) fail(`Project ${projectId} has no Branch for the environment ${name}.`);
  return branch.id;
}

const { data: apps, error } = await client.GET('/v1/apps', {
  params: { query: { projectId } },
});
if (error !== undefined || apps === undefined) {
  fail(`GET /v1/apps?projectId=${projectId} failed: ${JSON.stringify(error)}`);
}

function urlOf(entry: string, branchId: string): string {
  const domain = apps?.data.find(
    (app) => app.logicalId === `${stack}.${entry}` && app.branchId === branchId,
  )?.appEndpointDomain;
  if (domain === undefined || domain.length === 0) {
    fail(`Branch ${branchId} has no '${stack}.${entry}' app with an endpoint domain.`);
  }
  return /^https?:\/\//.test(domain) ? domain.replace(/\/$/, '') : `https://${domain}`;
}

const branchId = branchOf(environment);
const expected = { API_URL: urlOf('api', branchId), WEB_URL: urlOf('web', branchId) };
console.log(`${environment}\napi: ${expected.API_URL}\nweb: ${expected.WEB_URL}`);

interface Reply {
  readonly service: string;
  readonly urls: Readonly<Record<string, string | undefined>>;
  readonly api?: Reply;
  readonly greeting?: string;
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

/** Asks production's web, and so its api, for a reply; each one writes a row to production's database. Returns the rows counted. */
async function productionVisits(): Promise<number> {
  const res = await fetch(urlOf('web', branchOf('production')), {
    signal: AbortSignal.timeout(30_000),
  });
  const reply: unknown = await res.json();
  const visits = isReply(reply) ? reply.api?.data?.visits : undefined;
  if (typeof visits !== 'number') fail(`production's web answered ${JSON.stringify(reply)}.`);
  return visits;
}

/** The preview and production each have their own database, and the preview's DATABASE_URL reaches its own. */
async function checkOwnDatabase(previewVisits: number, production: number): Promise<void> {
  const { data: databases, error: databasesError } = await client.GET('/v1/databases', {
    params: { query: { projectId } },
  });
  if (databasesError !== undefined || databases === undefined) {
    fail(`GET /v1/databases?projectId=${projectId} failed: ${JSON.stringify(databasesError)}`);
  }
  const databaseOn = (branch: string) =>
    databases?.data.find((db) => db.logicalId === `${stack}.database` && db.branchId === branch)
      ?.id;
  const previewDatabase = databaseOn(branchId);
  const productionDatabase = databaseOn(branchOf('production'));
  if (previewDatabase === undefined || productionDatabase === undefined) {
    fail(
      `Expected a '${stack}.database' database on both Branches, found ${String(previewDatabase)} (${environment}) and ${String(productionDatabase)} (production).`,
    );
  }
  if (previewDatabase === productionDatabase) {
    fail(`The ${environment} and production Branches share the database ${previewDatabase}.`);
  }
  // Each call to production writes one row, and a failed call may have written it, so none is retried.
  const productionAfter = await productionVisits().catch((error: unknown) =>
    fail(`production's web did not answer after the ${environment} checks: ${String(error)}`),
  );
  if (productionAfter !== production + 1) {
    fail(
      `production counted ${productionAfter} rows after the ${environment} checks, expected ${production + 1}: the api in ${environment} wrote to production's database.`,
    );
  }
  console.log(
    `${environment} has its own database (${previewDatabase}, production's is ${productionDatabase}): its api counted ${previewVisits} rows, and production gained none of them.`,
  );
}

// Production's count before the preview's checks.
const production = environment === 'production' ? 0 : await productionVisits();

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
      if (web.api.greeting !== greeting) {
        fail('api did not read GREETING as the value set on the platform.');
      }
      console.log(
        'Both Services hold both URLs, web reached api through API_URL, api wrote a row and an object, and api read GREETING.',
      );
      if (environment !== 'production') await checkOwnDatabase(data.visits, production);
      process.exit(0);
    }
    lastError = `GET ${expected.WEB_URL} returned ${res.status}: ${(await res.text()).slice(0, 2000)}`;
  } catch (err) {
    lastError = err instanceof Error ? err.message : String(err);
  }
  await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
}
console.error(`The Services never answered within the deadline. Last error: ${lastError}`);
process.exit(1);
