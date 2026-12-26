/**
 * The authoring + control entry: node factories, Load, configOf, hydrate,
 * and the model types. Imports nothing — bundling a module that uses this
 * entry ships only this code. (/control carves out of here when the control
 * surface grows.) Pure barrel — no implementations live here.
 */

export type { PlainPointer, Pointer } from '@internal/foundation/pointer';
export { isPlainPointer, isSecretPointer } from '@internal/foundation/pointer';
export type { SECRET_BOX, SecretString } from '@internal/foundation/secret';
export { isSecretString, SecretBox } from '@internal/foundation/secret';
export type { ComposerVersion } from '../composer-version.ts';
export type {
  Config,
  ConfigDeclaration,
  ConfigParam,
  Connection,
  Params,
  Values,
} from '../config.ts';
export {
  configOf,
  inputManifest,
  number,
  param,
  string,
} from '../config.ts';
export type { Contract, ContractStyle } from '../contract.ts';
export type {
  AppConfigurationRead,
  AuthoredEdge,
  BoundaryPort,
  Edge,
  Graph,
  GraphNode,
  InputBindingUse,
  LoadOptions,
  NodeId,
  ParamBinding,
  PortEndpoint,
  RootInputField,
  SecretSourceUse,
  ValueRead,
} from '../graph.ts';
export {
  assertAppName,
  GraphCheckError,
  Load,
  LoadError,
  RESOURCE_OUT_PORT,
} from '../graph.ts';
export { hydrate, hydrateSync } from '../hydrate.ts';
export type { ModuleInput, ModuleInputField } from '../module-input.ts';
export type {
  AppRootContext,
  AppRootNode,
  BuildAdapter,
  COMPOSER_VERSION,
  DepBindings,
  DependencyEnd,
  Deps,
  Expose,
  Hydrated,
  HydratedDeps,
  InputBinding,
  InputBindingOf,
  InputRef,
  InputValueOf,
  ModuleBuilder,
  ModuleContext,
  ModuleNode,
  ModuleOutputs,
  NODE,
  ParamBindings,
  ParamSource,
  ParamSourceOptions,
  ProvisionedRef,
  ProvisionNeed,
  RefPort,
  ResourceNode,
  ResourceProps,
  ResourcePropsMember,
  RunnableServiceNode,
  SecretSource,
  SecretSourceOptions,
  ServiceNode,
  SourceOptions,
  SourceValue,
  ValueResourceNode,
} from '../node.ts';
export {
  appRoot,
  dependency,
  freezeNode,
  isNode,
  isParamSource,
  isProvisionNeed,
  isSecretSource,
  isValueResource,
  module,
  paramSource,
  provisionNeed,
  ResourceNodeBase,
  resource,
  secretSource,
  service,
  slotsOf,
  valueResource,
} from '../node.ts';
export type {
  EnvironmentFacts,
  PlainData,
  RealValuesOf,
  RuntimeValue,
  VALUE_RESOURCE,
  Value,
} from '../value.ts';
export { isValue, resolve } from '../value.ts';
