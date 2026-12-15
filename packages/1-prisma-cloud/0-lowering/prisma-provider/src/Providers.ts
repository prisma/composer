// Modified by Prisma: only the collection tag is kept. Composer wires the providers itself, in `@internal/lowering`.
import * as Provider from 'alchemy/Provider';

/** The collection the copied resources name in their types. A Composer deploy registers them in the one in `@internal/lowering`. */
export class Providers extends Provider.ProviderCollection<Providers>()('Prisma') {}
