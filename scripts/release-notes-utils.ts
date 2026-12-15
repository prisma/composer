export const RELEASE_NOTES_PLACEHOLDER = '<!-- release-notes:';

export function releaseNotesPath(version: string): string {
  return `docs/releases/v${version}.md`;
}

export function releaseNotesTemplate(): string {
  return [
    '## Breaking changes',
    '',
    `${RELEASE_NOTES_PLACEHOLDER} replace this comment with each breaking change since the previous release`,
    'and what a user does about it, including whether deployed environments must be destroyed and',
    'deployed again. Write "None." if there are none. -->',
    '',
  ].join('\n');
}

export function versionOf(packageJson: string): string {
  const parsed: { version?: unknown } = JSON.parse(packageJson);
  if (typeof parsed.version !== 'string' || parsed.version.length === 0) {
    throw new Error('package.json has no version');
  }
  return parsed.version;
}

function hasText(notes: string): boolean {
  let inComment = false;
  for (const line of notes.split('\n')) {
    let rest = line;
    let text = '';
    while (rest.length > 0) {
      if (inComment) {
        const end = rest.indexOf('-->');
        if (end === -1) break;
        rest = rest.slice(end + 3);
        inComment = false;
      } else {
        const start = rest.indexOf('<!--');
        if (start === -1) {
          text += rest;
          break;
        }
        text += rest.slice(0, start);
        rest = rest.slice(start + 4);
        inComment = true;
      }
    }
    if (text.trim() !== '' && !text.trimStart().startsWith('#')) return true;
  }
  return false;
}

export interface ReleaseNotesInput {
  readonly baseVersion: string;
  readonly headVersion: string;
  readonly notes: string | undefined;
}

export function releaseNotesProblems({
  baseVersion,
  headVersion,
  notes,
}: ReleaseNotesInput): string[] {
  if (baseVersion === headVersion) return [];
  const path = releaseNotesPath(headVersion);
  if (notes === undefined) {
    return [
      `This pull request releases v${headVersion} but has no ${path}. Run \`pnpm bump-minor\`, or add the file.`,
    ];
  }
  if (notes.includes(RELEASE_NOTES_PLACEHOLDER)) {
    return [
      `${path} still holds the placeholder comment. List the breaking changes, or write "None.".`,
    ];
  }
  if (!hasText(notes)) {
    return [`${path} has no text under its headings. List the breaking changes, or write "None.".`];
  }
  return [];
}

export interface GithubReleaseInput {
  readonly version: string;
  readonly sha: string;
  readonly releaseExists: boolean;
  readonly notesFile: string | undefined;
}

export function githubReleaseArgs({
  version,
  sha,
  releaseExists,
  notesFile,
}: GithubReleaseInput): string[] {
  const tag = `v${version}`;
  if (releaseExists) return ['release', 'edit', tag, '--target', sha, '--title', tag];
  const notes = notesFile === undefined ? [] : ['--notes-file', notesFile];
  return [
    'release',
    'create',
    tag,
    '--target',
    sha,
    '--title',
    tag,
    '--latest=false',
    ...notes,
    '--generate-notes',
  ];
}
