/** Prisma Cloud's resources that hold what users stored, for the question a deploy asks before it deletes one. */
import type { DataResourceDescriptor, StoredResource } from '@internal/core/config';

function text(resource: StoredResource, attribute: string): string | undefined {
  const value = resource.attributes[attribute];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** A row of a release before ADR-0057 has another ID than its node's address, and its platform row may have no logical ID. */
function addressOf(resource: StoredResource): string {
  return text(resource, 'logicalId') ?? resource.id;
}

function identifiedBy(attribute: string): DataResourceDescriptor['identify'] {
  return (resource) => {
    const platformId = text(resource, attribute);
    if (platformId === undefined) {
      throw new Error(`prisma-cloud: the stored resource "${resource.id}" has no ${attribute}.`);
    }
    return { address: addressOf(resource), platformId };
  };
}

/** Undefined when the address is not known to be the node's full address. */
function keepAddressWith(factory: string): (resource: StoredResource) => string | undefined {
  return (resource) => {
    const segments = text(resource, 'logicalId')?.split('.');
    const id = segments?.at(-1);
    if (segments === undefined || id === undefined || segments.length < 2) return undefined;
    const inCode = `In code: provision(<the renamed entry>, { id: '${id}' }).`;
    return segments.length === 2
      ? `${inCode} In config(): <new key>: ${factory}({ id: '${id}' }).`
      : inCode;
  };
}

export const DATA_RESOURCES: Readonly<Record<string, DataResourceDescriptor>> = {
  'Prisma.Database': {
    kind: 'database',
    identify: identifiedBy('databaseId'),
    deleteCommand: (resource) => {
      const id = text(resource, 'databaseId');
      const project = text(resource, 'projectId');
      return id === undefined || project === undefined
        ? undefined
        : `prisma postgres delete ${id} --project ${project} --confirm ${id}`;
    },
    keepAddress: keepAddressWith('prismaPostgres'),
  },
  'Prisma.Bucket': {
    kind: 'bucket',
    identify: identifiedBy('bucketId'),
    deleteCommand: (resource) => {
      const id = text(resource, 'bucketId');
      return id === undefined ? undefined : `prisma bucket delete ${id} --confirm ${id}`;
    },
    keepAddress: keepAddressWith('bucket'),
  },
  'Prisma.Project': {
    kind: 'project',
    identify: identifiedBy('projectId'),
    neverDeleted: true,
  },
};
