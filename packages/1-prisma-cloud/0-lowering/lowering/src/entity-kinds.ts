/** The `kind` of each deployment entity on Prisma Cloud. */
export const ENTITY_KINDS = {
  project: 'project',
  computeService: 'compute-service',
  postgresDatabase: 'postgres-database',
  bucket: 'bucket',
  publicUrl: 'public-url',
} as const;
