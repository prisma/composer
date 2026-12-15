/** The `kind` of each deployment entity Prisma Cloud reports, as `prisma deploy` and `prisma deploy list` print it. */
export const ENTITY_KINDS = {
  project: 'project',
  computeService: 'compute-service',
  postgresDatabase: 'postgres-database',
  bucket: 'bucket',
} as const;
