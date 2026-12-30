#!/usr/bin/env bun
/**
 * Appends one event through the deployed jobs service and reads it back.
 * Non-zero exit on any failure, with one exception: the platform's ingress
 * sometimes answers 502 while the streams service starts (gotchas.md,
 * "Service-to-service HTTP fails after a quiet minute"), so an append that
 * gets that page is reported and tried once more.
 * Requires PRISMA_SERVICE_TOKEN; STACK_NAME overrides the project name.
 */

import { createManagementApiClient } from '@prisma/management-api-sdk';

const READY_DEADLINE_MS = 120_000;
const RETRY_DELAY_MS = 10_000;

const token = process.env['PRISMA_SERVICE_TOKEN'];
if (token === undefined || token.length === 0) {
  console.error('PRISMA_SERVICE_TOKEN is required');
  process.exit(1);
}
const stack = process.env['STACK_NAME'] ?? 'streams-example';

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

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

async function findJobsUrl(): Promise<string> {
  const projectId = await findProjectId(stack);
  if (projectId === undefined) fail(`No project named '${stack}' in the workspace.`);
  const { data: apps, error } = await client.GET('/v1/apps', { params: { query: { projectId } } });
  if (error !== undefined || apps === undefined) {
    fail(`GET /v1/apps?projectId=${projectId} failed: ${JSON.stringify(error)}`);
  }
  const domain = apps.data.find((app) => app.logicalId === `${stack}.jobs`)?.appEndpointDomain;
  if (domain === undefined || domain.length === 0) {
    fail(`Project ${projectId} has no '${stack}.jobs' app with an endpoint domain.`);
  }
  return /^https?:\/\//.test(domain) ? domain.replace(/\/$/, '') : `https://${domain}`;
}

async function untilJobsAnswers(url: string): Promise<void> {
  const deadline = Date.now() + READY_DEADLINE_MS;
  let last = '';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(30_000) });
      if (res.ok) return;
      last = `${res.status} ${(await res.text()).slice(0, 200)}`;
    } catch (error) {
      last = String(error);
    }
    await sleep(3_000);
  }
  fail(`The jobs service never became reachable. Last answer: ${last}`);
}

const url = await findJobsUrl();
console.log(`Jobs URL: ${url}`);
await untilJobsAnswers(url);

const event = { kind: 'e2e-verify', run: crypto.randomUUID() };

async function append(): Promise<{ status: number; body: string }> {
  const res = await fetch(`${url}/jobs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(event),
    signal: AbortSignal.timeout(60_000),
  });
  return { status: res.status, body: await res.text() };
}

// The jobs app answers 502 itself for any streams failure, a dropped connection included, so the status alone proves nothing.
const isIngress502 = ({ status, body }: { status: number; body: string }): boolean =>
  status === 502 && body.includes('<title>502 Bad Gateway</title');

let appended = await append();
const retried = isIngress502(appended);
if (retried) {
  console.log(
    `::warning title=Streams append got a 502 from the ingress::Known platform fault while a service starts; trying once more. ${appended.body.slice(0, 160).replace(/\s+/g, ' ')}`,
  );
  await sleep(RETRY_DELAY_MS);
  appended = await append();
}
if (appended.status !== 201) {
  fail(`POST /jobs returned ${appended.status}: ${appended.body.slice(0, 500)}`);
}

const read = await fetch(`${url}/jobs`, { signal: AbortSignal.timeout(60_000) });
const text = await read.text();
if (read.status !== 200) fail(`GET /jobs returned ${read.status}: ${text.slice(0, 500)}`);
const copies = text.split(event.run).length - 1;
if (copies === 0) fail(`The appended event is missing from GET /jobs: ${text.slice(0, 500)}`);
if (copies > 1 && !retried) fail(`One append was stored ${copies} times: ${text.slice(0, 500)}`);
console.log('Round trip OK: POST /jobs, then GET /jobs returned the event.');
