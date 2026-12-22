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

  it('asks for a retry when the transparency log already has the entry (409)', () => {
    const result = classifyPublishResult({
      code: 1,
      output: 'npm error error creating tlog entry - (409)',
    });
    assert.deepEqual(result, { ok: false, alreadyPublished: false, retryable: true });
  });
});

describe('publishUntilSettled', () => {
  const logError = {
    name: '@prisma/composer',
    code: 1,
    output:
      'npm error code TLOG_CREATE_ENTRY_ERROR\nnpm error error creating tlog entry - (500) unexpected result from transparency log',
  };

  function registryAnswering(...results) {
    let calls = 0;
    return { calls: () => calls, publish: async () => results[calls++] };
  }

  it('prints what the first attempt said before it publishes again', async (t) => {
    const log = t.mock.method(console, 'log', () => {});
    await publishUntilSettled(registryAnswering(logError, logError).publish);
    assert.equal(log.mock.callCount(), 1);
    assert.ok(log.mock.calls[0].arguments[0].includes(logError.output));
  });

  it('takes the second answer after a transparency log error', async () => {
    const published = {
      name: '@prisma/composer',
      code: 1,
      output: 'npm error You cannot publish over the previously published versions: 0.46.0.',
    };
    const registry = registryAnswering(logError, published);
    assert.deepEqual(await publishUntilSettled(registry.publish), {
      result: published,
      classification: { ok: true, alreadyPublished: true, retryable: false },
    });
  });

  it('fails when the second answer is the same error', async () => {
    const registry = registryAnswering(logError, logError);
    const { classification } = await publishUntilSettled(registry.publish);
    assert.equal(classification.ok, false);
    assert.equal(registry.calls(), 2);
  });

  it('does not repeat a failure that is not retryable', async () => {
    const registry = registryAnswering({ name: 'x', code: 1, output: 'npm error code ENEEDAUTH' });
    const { classification } = await publishUntilSettled(registry.publish);
    assert.equal(classification.ok, false);
    assert.equal(registry.calls(), 1);
  });
});
