// Small, dependency-free JSON-Schema subset used by the `zhao_check`
// calculator. It validates the shape of caller input only.

function typeName(value) {
  if (Array.isArray(value)) return 'array';
  if (value === null) return 'null';
  if (Number.isInteger(value)) return 'integer';
  return typeof value;
}

export function validateSchema(schema, value, path = 'args') {
  const errors = [];
  if (!schema || typeof schema !== 'object') return errors;
  const actual = typeName(value);
  if (schema.type) {
    const accepted = Array.isArray(schema.type) ? schema.type : [schema.type];
    const ok = accepted.includes(actual) || (accepted.includes('number') && actual === 'integer');
    if (!ok) {
      errors.push(`${path}: expected ${accepted.join('|')}, got ${actual}`);
      return errors;
    }
  }
  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(`${path}: must be one of ${schema.enum.join(', ')}`);
  }
  if (actual === 'string') {
    if (Number.isInteger(schema.minLength) && value.length < schema.minLength) errors.push(`${path}: shorter than ${schema.minLength}`);
    if (Number.isInteger(schema.maxLength) && value.length > schema.maxLength) errors.push(`${path}: longer than ${schema.maxLength}`);
    if (schema.pattern) {
      try {
        if (!new RegExp(schema.pattern).test(value)) errors.push(`${path}: does not match ${schema.pattern}`);
      } catch {
        // An invalid pattern authored inside this package is ignored here; static tests catch it.
      }
    }
  }
  if (actual === 'number' || actual === 'integer') {
    if (!Number.isFinite(value)) errors.push(`${path}: must be finite`);
    if (typeof schema.minimum === 'number' && value < schema.minimum) errors.push(`${path}: below ${schema.minimum}`);
    if (typeof schema.maximum === 'number' && value > schema.maximum) errors.push(`${path}: above ${schema.maximum}`);
  }
  if (actual === 'array') {
    if (Number.isInteger(schema.minItems) && value.length < schema.minItems) errors.push(`${path}: needs at least ${schema.minItems} item(s)`);
    if (Number.isInteger(schema.maxItems) && value.length > schema.maxItems) errors.push(`${path}: allows at most ${schema.maxItems} item(s)`);
    if (schema.items) value.forEach((item, index) => errors.push(...validateSchema(schema.items, item, `${path}[${index}]`)));
  }
  if (actual === 'object') {
    for (const key of schema.required || []) {
      if (!Object.prototype.hasOwnProperty.call(value, key) || value[key] === undefined) errors.push(`${path}.${key}: required`);
    }
    const properties = schema.properties || {};
    for (const [key, child] of Object.entries(value)) {
      if (Object.prototype.hasOwnProperty.call(properties, key)) {
        errors.push(...validateSchema(properties[key], child, `${path}.${key}`));
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}.${key}: unknown field`);
      }
    }
  }
  return errors;
}
