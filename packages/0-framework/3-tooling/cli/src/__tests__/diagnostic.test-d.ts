import { expectTypeOf, test } from 'bun:test';
import type { Diagnostic as EngineDiagnostic } from '@prisma/cli-engine/protocol';
import type { Diagnostic } from '../diagnostic.ts';

test("Composer's diagnostic is the engine's", () => {
  expectTypeOf<Diagnostic>().toEqualTypeOf<EngineDiagnostic>();
});
