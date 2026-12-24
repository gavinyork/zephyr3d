// Builders for the output schemas of the editor tools, and a validator for the part of JSON Schema
// they use (type, properties, additionalProperties, items, enum, anyOf).
//
// Clients reject a result that does not match the output schema of its tool, so the schemas say
// what a result holds without ruling out what it might also hold: no field is required, objects
// may hold more fields than listed, and every value may be null, since the bridge turns undefined
// and non-finite numbers into null. Where a value can take several shapes, leave its type out and
// say so in the description.

const withDescription = (schema, description) => (description ? { ...schema, description } : schema);

/** A string, or null */
export const str = (description) => withDescription({ type: ['string', 'null'] }, description);
/** A number, or null */
export const num = (description) => withDescription({ type: ['number', 'null'] }, description);
/** An integer, or null */
export const int = (description) => withDescription({ type: ['integer', 'null'] }, description);
/** A boolean, or null */
export const bool = (description) => withDescription({ type: ['boolean', 'null'] }, description);
/** One of the given values, or null */
export const enumOf = (values, description) => withDescription({ enum: [...values, null] }, description);
/** Any value: for values of several shapes, described in words */
export const any = (description) => withDescription({}, description);
/** An array of items of the given schema, or null */
export const arr = (items, description) =>
  withDescription({ type: ['array', 'null'], items: items ?? {} }, description);
/** An array of numbers, such as a vector or a color, or null */
export const vec = (description) => arr({ type: ['number', 'null'] }, description);
/** An object with the given fields and possibly others, or null */
export const obj = (properties, description) =>
  withDescription({ type: ['object', 'null'], properties }, description);
/** An object keyed by names not known in advance, each value of the given schema, or null */
export const map = (values, description) =>
  withDescription({ type: ['object', 'null'], additionalProperties: values ?? {} }, description);
/** A value matching at least one of the given schemas */
export const anyOf = (schemas, description) => withDescription({ anyOf: schemas }, description);

/** The err field every tool result may carry */
export const ERR = str('Why the tool failed; absent or null when it succeeded');

/** Notes the editor adds to a result when it had to cut an array of it short */
export const RESULT_TRUNCATED = arr(str(), 'Arrays of the result that were too long and were cut short');

/**
 * The output schema of a tool: an object with the given fields and err. The result is the
 * structured content of the tool call; its text content is the same object as JSON.
 */
export const result = (properties, description) =>
  withDescription(
    { type: 'object', properties: { ...properties, err: ERR, result_truncated: RESULT_TRUNCATED } },
    description
  );

/** The output schema of a tool whose result is an array or a plain value, sent as { result } */
export const wrapped = (schema, description) =>
  withDescription({ type: 'object', properties: { result: schema } }, description);

/**
 * The output schema of a tool returning an image: the image is a content block of its own, and
 * the structured content holds the other fields and the MIME type of the image.
 */
export const image = (properties, description) =>
  result({ ...properties, mimeType: str('MIME type of the image content block') }, description);

const JSON_TYPES = {
  string: (value) => typeof value === 'string',
  number: (value) => typeof value === 'number',
  integer: (value) => Number.isInteger(value),
  boolean: (value) => typeof value === 'boolean',
  null: (value) => value === null,
  array: (value) => Array.isArray(value),
  object: (value) => !!value && typeof value === 'object' && !Array.isArray(value)
};

/**
 * Checks a value against a schema made with the builders above. Returns the mismatches, as
 * `path: problem` lines, empty when the value matches.
 */
export function validateOutput(schema, value, path = '$', errors = []) {
  if (!schema || typeof schema !== 'object' || errors.length >= 20) {
    return errors;
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => JSON_TYPES[type]?.(value))) {
      errors.push(
        `${path}: expected ${types.join(' or ')}, got ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value}`
      );
      return errors;
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((item) => item === value)) {
    errors.push(`${path}: ${JSON.stringify(value)} is not one of ${JSON.stringify(schema.enum)}`);
  }
  if (Array.isArray(schema.anyOf)) {
    const matched = schema.anyOf.some((option) => validateOutput(option, value, path, []).length === 0);
    if (!matched) {
      errors.push(`${path}: matches none of anyOf`);
    }
  }
  if (Array.isArray(value)) {
    if (schema.items) {
      value.forEach((item, index) => validateOutput(schema.items, item, `${path}[${index}]`, errors));
    }
  } else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      const property = schema.properties?.[key];
      if (property) {
        validateOutput(property, child, `${path}.${key}`, errors);
      } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        validateOutput(schema.additionalProperties, child, `${path}.${key}`, errors);
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}.${key}: not allowed`);
      }
    }
  }
  return errors;
}
