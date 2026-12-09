// Type-checked by src/client/bundle-without-next.test.ts with `next` resolved to an empty module.
// @ts-expect-error next is not here: the import has nothing to find
import type { NextResponse } from 'next/server.js';
import { CommonControllerRPC } from '../other-compiled-test-sources/bundle/index.mjs';

// the failed import leaves an error type behind; used here so the import stays
export type NextResponseIsMissing = NextResponse;

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

// a procedure that returns NextResponse.json(...): the bundle keeps the body type without next
const fromProcedure = await CommonControllerRPC.getHelloWorldProcedureNextResponse();
export const procedureBodyIsExact: Equal<typeof fromProcedure, { hello: string }> = true;

// a plain return value, for comparison
const fromLiteral = await CommonControllerRPC.getHelloWorldObjectLiteral();
export const literalBodyIsExact: Equal<typeof fromLiteral, { hello: string }> = true;
