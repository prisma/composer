import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { releaseNotesProblems, releaseNotesTemplate } from './release-notes-utils.ts';

describe('releaseNotesProblems', () => {
  it('ignores a pull request that does not change the version', () => {
    assert.deepEqual(
      releaseNotesProblems({ baseVersion: '0.43.0', headVersion: '0.43.0', notes: undefined }),
      [],
    );
  });

  it('refuses a release without notes', () => {
    const [problem] = releaseNotesProblems({
      baseVersion: '0.43.0',
      headVersion: '0.44.0',
      notes: undefined,
    });
    assert.match(problem ?? '', /docs\/releases\/v0\.44\.0\.md/);
  });

  it('refuses notes that still hold the template placeholder', () => {
    const [problem] = releaseNotesProblems({
      baseVersion: '0.43.0',
      headVersion: '0.44.0',
      notes: releaseNotesTemplate('0.44.0'),
    });
    assert.match(problem ?? '', /placeholder/);
  });

  it('accepts written notes', () => {
    const notes = '# v0.44.0\n\n## Breaking changes\n\nNone.\n';
    assert.deepEqual(
      releaseNotesProblems({ baseVersion: '0.43.0', headVersion: '0.44.0', notes }),
      [],
    );
  });
});
