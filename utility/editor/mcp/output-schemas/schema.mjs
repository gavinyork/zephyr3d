// Builders for the output schemas of the editor tools, and a validator for the part of JSON Schema
// they use (type, properties, additionalProperties, items, enum, anyOf). validateInput checks the
// arguments of the tools editor plugins add against the input schemas they declare.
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
  result({ ...properties, mime_type: str('MIME type of the image content block') }, description);

const JSON_TYPES = {
  string: (value) => typeof value === 'string',
  number: (value) => typeof value === 'number',
  integer: (value) => Number.isInteger(value),
  boolean: (value) => typeof value === 'boolean',
  null: (value) => value === null,
  array: (value) => Array.isArray(value),
  object: (value) => !!value && typeof value === 'object' && !Array.isArray(value)
};

const describeJsonType = (value) => (value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value);

/**
 * Checks the arguments of a tool call against the input schema the tool declares. Covers type,
 * enum, const, required, properties, additionalProperties, items, minItems, maxItems, minimum,
 * maximum, minLength, maxLength, anyOf and oneOf; other keywords are not checked. Returns the
 * problems, as `path: problem` lines, empty when the arguments match.
 */
export function validateInput(schema, value, path = 'arguments', errors = []) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema) || errors.length >= 20) {
    return errors;
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => JSON_TYPES[type]?.(value))) {
      errors.push(`${path}: expected ${types.join(' or ')}, got ${describeJsonType(value)}`);
      return errors;
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((item) => item === value)) {
    errors.push(`${path}: ${JSON.stringify(value)} is not one of ${JSON.stringify(schema.enum)}`);
  }
  if (schema.const !== undefined && schema.const !== value) {
    errors.push(`${path}: must be ${JSON.stringify(schema.const)}`);
  }
  if (Array.isArray(schema.anyOf)) {
    if (!schema.anyOf.some((option) => validateInput(option, value, path, []).length === 0)) {
      errors.push(`${path}: matches none of the allowed forms`);
    }
  }
  if (Array.isArray(schema.oneOf)) {
    const matched = schema.oneOf.filter((option) => validateInput(option, value, path, []).length === 0).length;
    if (matched !== 1) {
      errors.push(`${path}: ${matched ? 'matches more than one' : 'matches none'} of the allowed forms`);
    }
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push(`${path}: ${value} is less than the minimum ${schema.minimum}`);
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push(`${path}: ${value} is greater than the maximum ${schema.maximum}`);
    }
  } else if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      errors.push(`${path}: shorter than ${schema.minLength} characters`);
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      errors.push(`${path}: longer than ${schema.maxLength} characters`);
    }
  } else if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      errors.push(`${path}: fewer than ${schema.minItems} items`);
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      errors.push(`${path}: more than ${schema.maxItems} items`);
    }
    if (schema.items && typeof schema.items === 'object' && !Array.isArray(schema.items)) {
      value.forEach((item, index) => validateInput(schema.items, item, `${path}[${index}]`, errors));
    }
  } else if (value && typeof value === 'object') {
    for (const key of Array.isArray(schema.required) ? schema.required : []) {
      if (value[key] === undefined) {
        errors.push(`${path}.${key}: required`);
      }
    }
    for (const [key, child] of Object.entries(value)) {
      const property = schema.properties?.[key];
      if (property) {
        validateInput(property, child, `${path}.${key}`, errors);
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}.${key}: not an argument of this tool`);
      } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        validateInput(schema.additionalProperties, child, `${path}.${key}`, errors);
      }
    }
  }
  return errors;
}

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
