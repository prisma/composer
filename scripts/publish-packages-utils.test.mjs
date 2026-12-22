import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { classifyPublishResult, publishUntilSettled } from './publish-packages-utils.mjs';

describe('classifyPublishResult', () => {
  it('treats exit 0 as ok and not already-published', () => {
    const result = classifyPublishResult({
      code: 0,
      output: '+ @prisma/composer@0.9.0',
    });
    assert.deepEqual(result, { ok: true, alreadyPublished: false, retryable: false });
  });

  it('treats npm "cannot publish over previously published" as ok with alreadyPublished', () => {
    const result = classifyPublishResult({
      code: 1,
      output: [
        'npm notice 📦  @prisma/composer-prisma-cloud@0.9.0',
        'npm error You cannot publish over the previously published versions: 0.9.0.',
        'npm error A complete log of this run can be found in: ...',
      ].join('\n'),
    });
    assert.deepEqual(result, { ok: true, alreadyPublished: true, retryable: false });
  });

  it('treats other non-zero exits as failures', () => {
    const result = classifyPublishResult({
      code: 1,
      output: [
        'npm error code ENEEDAUTH',
        'npm error need auth This command requires you to be logged in to https://registry.npmjs.org',
      ].join('\n'),
    });
    assert.deepEqual(result, { ok: false, alreadyPublished: false, retryable: false });
  });

  it('treats spawn errors (no captured npm output) as failures', () => {
    const result = classifyPublishResult({
      code: 1,
      output: 'spawn error: ENOENT',
    });
    assert.deepEqual(result, { ok: false, alreadyPublished: false, retryable: false });
  });

  it('asks for a retry when the transparency log already has the entry', () => {
    const result = classifyPublishResult({
      code: 1,
      output: 'npm error code TLOG_CREATE_ENTRY_ERROR\nnpm error error creating tlog entry - (409)',
    });
    assert.deepEqual(result, { ok: false, alreadyPublished: false, retryable: true });
  });
});

describe('publishUntilSettled', () => {
  const staged = {
    name: '@prisma/composer',
    code: 1,
    output:
      'npm error code E409\nnpm error 409 Conflict - PUT https://registry.npmjs.org/@prisma%2fcomposer - Cannot publish over previously staged version "0.46.0".',
  };
  const published = {
    name: '@prisma/composer',
    code: 1,
    output: 'npm error You cannot publish over the previously published versions: 0.46.0.',
  };

  function registryAnswering(...results) {
    const waits = [];
    let calls = 0;
    return {
      waits,
      calls: () => calls,
      publish: async () => results[Math.min(calls++, results.length - 1)],
      wait: async (ms) => {
        waits.push(ms);
      },
    };
  }

  it('publishes a staged version again until the registry says it is published', async () => {
    const registry = registryAnswering(staged, staged, published);
    const settled = await publishUntilSettled(registry.publish, registry.wait);
    assert.deepEqual(settled, {
      result: published,
      classification: { ok: true, alreadyPublished: true, retryable: false },
    });
    assert.deepEqual(registry.waits, [5_000, 15_000]);
  });

  it('fails when the registry never publishes the staged version', async () => {
    const registry = registryAnswering(staged);
    const { classification } = await publishUntilSettled(registry.publish, registry.wait);
    assert.equal(classification.ok, false);
    assert.deepEqual(registry.waits, [5_000, 15_000, 30_000]);
  });

  it('does not repeat a failure that is not retryable', async () => {
    const registry = registryAnswering({ name: 'x', code: 1, output: 'npm error code ENEEDAUTH' });
    const { classification } = await publishUntilSettled(registry.publish, registry.wait);
    assert.equal(classification.ok, false);
    assert.equal(registry.calls(), 1);
  });
});
