/** Prisma Cloud's resources that hold what users stored, for the question a deploy asks before it deletes one. */
import type { DataResourceDescriptor, StoredResource } from '@internal/core/config';

function text(resource: StoredResource, attribute: string): string | undefined {
  const value = resource.attributes[attribute];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * A release before ADR-0057 recorded no logical ID and named the row by the address below the app
 * and `legacySuffix`, such as `catalog-db`. No address ends that way: below the app, it has only
 * letters, digits and dots.
 */
function identifiedBy(attribute: string, legacySuffix: string): DataResourceDescriptor['identify'] {
  return (resource) => {
    const platformId = text(resource, attribute);
    if (platformId === undefined) {
      throw new Error(`prisma-cloud: the stored resource "${resource.id}" has no ${attribute}.`);
    }
    const { app, id } = resource;
    const address =
      text(resource, 'logicalId') ??
      (id.endsWith(legacySuffix) ? `${app}.${id.slice(0, -legacySuffix.length)}` : id);
    return { address, platformId };
  };
}

export const DATA_RESOURCES: Readonly<Record<string, DataResourceDescriptor>> = {
  'Prisma.Database': {
    kind: 'database',
    identify: identifiedBy('databaseId', '-db'),
    deleteCommand: (resource) => {
      const id = text(resource, 'databaseId');
      const project = text(resource, 'projectId');
      return id === undefined || project === undefined
        ? undefined
        : `prisma postgres delete ${id} --project ${project} --confirm ${id}`;
    },
  },
  'Prisma.Bucket': {
    kind: 'bucket',
    identify: identifiedBy('bucketId', '-bucket'),
    deleteCommand: (resource) => {
      const id = text(resource, 'bucketId');
      return id === undefined ? undefined : `prisma bucket delete ${id} --confirm ${id}`;
    },
  },
};
