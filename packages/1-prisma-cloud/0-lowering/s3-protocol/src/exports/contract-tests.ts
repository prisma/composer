/**
 * Test support for `ObjectStore` implementations in other packages: the
 * contract suite every store runs. Imports `bun:test`, so only test files
 * may import this entrypoint.
 */
export {
  describeObjectStoreContract,
  type ObjectStoreContractSubject,
} from '../contract-tests/object-store-contract.ts';
