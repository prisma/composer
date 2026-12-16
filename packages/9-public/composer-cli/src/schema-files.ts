/** The JSON Schema file of each command's result, by command path, as this package publishes it under `cli/`. */
export const OUTPUT_SCHEMA_FILES = {
  deploy: 'deploy-output.schema.json',
  'deploy list': 'deploy-list-output.schema.json',
  dev: 'dev-output.schema.json',
  'dev url': 'dev-url-output.schema.json',
  'dev stop': 'dev-stop-output.schema.json',
  'emulator list': 'emulator-list-output.schema.json',
} as const;

/** The JSON Schema file of the run report, the file `prisma deploy --report` writes. */
export const RUN_REPORT_SCHEMA_FILE = 'run-report.schema.json';

/** How a reader imports a published schema file. */
export function publishedSchema(file: string): string {
  return `@prisma/composer-cli/cli/${file}`;
}
