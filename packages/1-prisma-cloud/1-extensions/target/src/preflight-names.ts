import type { Graph } from '@internal/core';
import { inputManifest, isParamSource, isSecretSource } from '@internal/core';
import { isGeneratedParamSource, isOriginParamSource } from './param.ts';
import { bindingPlace, platformVariableName, platformVariableNodes } from './platform-variable.ts';

const composerWritesItsValue = (binding: unknown): boolean =>
  isGeneratedParamSource(binding) || isOriginParamSource(binding);

export interface VariableName {
  readonly name: string;
  readonly secret: boolean;
}

function collectVariableNames(
  binding: unknown,
  serviceAddress: string,
  path: string,
  out: Map<string, VariableName>,
): void {
  if (composerWritesItsValue(binding)) return;
  if (isSecretSource(binding) || isParamSource(binding)) {
    const name = platformVariableName(binding, bindingPlace(path, serviceAddress));
    out.set(name, { name, secret: isSecretSource(binding) });
    return;
  }
  if (typeof binding !== 'object' || binding === null) return;
  for (const [key, member] of Object.entries(binding)) {
    collectVariableNames(member, serviceAddress, path === '' ? key : `${path}.${key}`, out);
  }
}

export function inputVariableNames(
  binding: unknown,
  serviceAddress: string,
): readonly VariableName[] {
  const names = new Map<string, VariableName>();
  collectVariableNames(binding, serviceAddress, '', names);
  return [...names.values()];
}

/** The platform variables that other services of the app read through their inputs and this one does not. */
export function namesOnlyOtherServicesRead(graph: Graph, address: string): readonly string[] {
  const namesOf = (own: boolean) =>
    inputManifest(graph)
      .filter(({ serviceAddress }) => (serviceAddress === address) === own)
      .flatMap(({ serviceAddress, binding }) => inputVariableNames(binding, serviceAddress))
      .map(({ name }) => name);
  const own = new Set(namesOf(true));
  return [...new Set(namesOf(false))].filter((name) => !own.has(name)).sort();
}

export interface UnreadVariable {
  readonly name: string;
  readonly node: string;
}

export function unreadVariables(graph: Graph): readonly UnreadVariable[] {
  const read = new Set(graph.valueReads.map((entry) => entry.resource));
  return platformVariableNodes(graph)
    .filter((node) => !read.has(node.address))
    .map((node) => ({ name: node.name, node: node.address }));
}
