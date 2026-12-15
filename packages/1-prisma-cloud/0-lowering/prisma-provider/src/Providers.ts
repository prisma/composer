import * as Provider from 'alchemy/Provider';

/** The collection tag the copied resources name in their types. Composer registers them in its own collection. */
export class Providers extends Provider.ProviderCollection<Providers>()('Prisma') {}
