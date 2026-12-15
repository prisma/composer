export const RELEASE_NOTES_PLACEHOLDER = '<!-- release-notes: replace this line -->';

export function releaseNotesPath(version: string): string {
  return `docs/releases/v${version}.md`;
}

export function releaseNotesTemplate(version: string): string {
  return [
    `# v${version}`,
    '',
    '## Breaking changes',
    '',
    RELEASE_NOTES_PLACEHOLDER,
    'List each breaking change since the previous release and what a user does about it,',
    'including whether deployed environments must be destroyed and deployed again.',
    'Write "None." if there are none.',
    '',
  ].join('\n');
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
    return [`${path} still holds the placeholder. List the breaking changes, or write "None.".`];
  }
  return [];
}
