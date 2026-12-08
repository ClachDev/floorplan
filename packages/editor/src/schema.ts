// Validation against measurements.schema.json, the format's specification. The schema is read
// from the repository root, its only copy.

import Ajv2020 from "ajv/dist/2020.js";
import schema from "../../../measurements.schema.json" with { type: "json" };
import type { Measurements } from "./types.js";

const ajv = new Ajv2020({ allErrors: true, strict: false });
const compiled = ajv.compile(schema);

/** The schema's complaints about `doc`, one line each; empty when it is valid. */
export function schemaErrors(doc: unknown): string[] {
  if (compiled(doc)) return [];
  return (compiled.errors ?? []).map((e) => `${e.instancePath || "/"} ${e.message ?? "is invalid"}`);
}

export function isValid(doc: unknown): doc is Measurements {
  return compiled(doc) === true;
}
