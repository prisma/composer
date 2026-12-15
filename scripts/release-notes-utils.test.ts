import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  githubReleaseArgs,
  releaseNotesProblems,
  releaseNotesTemplate,
  versionOf,
} from './release-notes-utils.ts';

const release = { baseVersion: '0.43.0', headVersion: '0.44.0' };

describe('releaseNotesProblems', () => {
  it('ignores a pull request that does not change the version', () => {
    assert.deepEqual(
      releaseNotesProblems({ baseVersion: '0.43.0', headVersion: '0.43.0', notes: undefined }),
      [],
    );
  });

  it('refuses a release without notes', () => {
    const [problem] = releaseNotesProblems({ ...release, notes: undefined });
    assert.match(problem ?? '', /docs\/releases\/v0\.44\.0\.md/);
  });

  it('refuses the untouched template', () => {
    const [problem] = releaseNotesProblems({ ...release, notes: releaseNotesTemplate() });
    assert.match(problem ?? '', /placeholder/);
  });

  it('refuses notes that are only headings', () => {
    const [problem] = releaseNotesProblems({ ...release, notes: '## Breaking changes\n\n' });
    assert.match(problem ?? '', /no text/);
  });

  it('refuses an empty file', () => {
    assert.equal(releaseNotesProblems({ ...release, notes: '' }).length, 1);
  });

  it('refuses notes whose only text is inside comments', () => {
    const notes = '## Breaking changes\n\n<!-- a note\nfor maintainers -->\n<!-- another -->\n';
    assert.equal(releaseNotesProblems({ ...release, notes }).length, 1);
  });

  it('accepts text beside a comment', () => {
    const notes = '## Breaking changes\n\n<!-- a note -->None.\n';
    assert.deepEqual(releaseNotesProblems({ ...release, notes }), []);
  });

  it('accepts written notes', () => {
    const notes = '## Breaking changes\n\nNone.\n';
    assert.deepEqual(releaseNotesProblems({ ...release, notes }), []);
  });
});

describe('versionOf', () => {
  it('reads the version', () => {
    assert.equal(versionOf('{"name":"x","version":"0.44.0"}'), '0.44.0');
  });

  it('refuses a manifest without a version', () => {
    assert.throws(() => versionOf('{"name":"x"}'));
  });
});

describe('githubReleaseArgs', () => {
  it('creates the release with its notes before the generated ones', () => {
    assert.deepEqual(
      githubReleaseArgs({
        version: '0.44.0',
        sha: 'abc',
        releaseExists: false,
        notesFile: 'docs/releases/v0.44.0.md',
      }),
      [
        'release',
        'create',
        'v0.44.0',
        '--target',
        'abc',
        '--title',
        'v0.44.0',
        '--latest=false',
        '--notes-file',
        'docs/releases/v0.44.0.md',
        '--generate-notes',
      ],
    );
  });

  it('creates the release with generated notes only when there is no notes file', () => {
    const args = githubReleaseArgs({
      version: '0.44.0',
      sha: 'abc',
      releaseExists: false,
      notesFile: undefined,
    });
    assert.ok(!args.includes('--notes-file'));
    assert.ok(args.includes('--generate-notes'));
  });

  it('only retargets an existing release', () => {
    assert.deepEqual(
      githubReleaseArgs({
        version: '0.44.0',
        sha: 'abc',
        releaseExists: true,
        notesFile: 'docs/releases/v0.44.0.md',
      }),
      ['release', 'edit', 'v0.44.0', '--target', 'abc', '--title', 'v0.44.0'],
    );
  });
});
