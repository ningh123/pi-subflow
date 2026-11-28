/**
 * JSON Schema for the subset of TypeScript a workflow script may use as the type argument of an
 * ask, and the conversions in both directions. The three parts live in their own modules so each
 * can be read and tested on its own: `schema-type.ts` reads TypeScript types, `schema-validate.ts`
 * checks values without TypeScript, and `schema-totype.ts` writes the TypeScript declaration of a
 * schema. This module only declares the types they share and re-exports them.
 */

/** A JSON Schema (draft 2020-12) restricted to the subset the three conversions support. */
export type JsonSchema = Record<string, unknown>;

/** The schema of a TypeScript type, or why the type is outside the subset. */
export type SchemaResult = { ok: true; schema: JsonSchema } | { ok: false; message: string };

/** Whether a value matches a schema; on failure, where and why. */
export type ValidationResult = { ok: true } | { ok: false; path: string; message: string };

/** The TypeScript declaration of a schema, or why the schema is outside the subset. */
export type TypeGenResult = { ok: true; declaration: string } | { ok: false; message: string };

export { schemaToType } from "./schema-totype.ts";
export { typeToSchema } from "./schema-type.ts";
export { validateSchema } from "./schema-validate.ts";
