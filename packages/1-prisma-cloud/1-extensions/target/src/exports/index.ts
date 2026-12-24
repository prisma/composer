/**
 * The authoring vocabulary for Prisma Cloud — nodes carrying their
 * connection and config knowledge. The driver is a parameter, so the extension
 * ships none and the client type is inferred. Imports @prisma/composer and
 * nothing else. Pure barrel — implementations live in the named modules.
 */

export type { BucketConfig } from '../bucket.ts';
export { bucket, bucketContract } from '../bucket.ts';
export { ComputeService, compute } from '../compute.ts';
export { configKey } from '../config-key.ts';
export type { GeneratedParamOptions } from '../param.ts';
export {
  generatedParam,
  isGeneratedParamSource,
  isOriginParamSource,
  serviceOrigin,
} from '../param.ts';
export type { PlatformVariablePayload } from '../platform-variable.ts';
export { variable } from '../platform-variable.ts';
export type { ProvisionedEdge } from '../provisioned-edges.ts';
export { provisionedEdges } from '../provisioned-edges.ts';
export type {
  HostnameStrategy,
  PrismaBuildStrategy,
  PublicUrlNode,
  PublicUrlOption,
  PublicUrlStrategy,
} from '../public-url.ts';
export { publicUrl } from '../public-url.ts';
export type { RawPostgresConfig } from '../raw-postgres.ts';
export { rawPostgres, rawPostgresContract } from '../raw-postgres.ts';
export type { RequiredPackHead, RequiredPackHeadCmp } from '../required-pack-head.ts';
export { requiredPackHead, requiredPackHeadOf } from '../required-pack-head.ts';
export type { CredentialsConfig, CredentialsContract } from '../s3-credentials.ts';
export { credentialsContract, s3Credentials } from '../s3-credentials.ts';
export { s3StoreService } from '../s3-store.ts';
export { STREAMS_API_KEY, STREAMS_API_KEY_ENV, streamsApiKeyNeed } from '../streams-keys.ts';
export type { UrlVariableNode } from '../url-variable.ts';
export { urlVariable } from '../url-variable.ts';
