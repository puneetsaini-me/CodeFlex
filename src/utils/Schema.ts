import type { JsonSchema } from '../types';

export interface ValidationResult<T = Record<string, unknown>> {
  ok: boolean;
  value: T;
  errors: string[];
}

/**
 * Minimal JSON-schema validator for tool arguments. Small local models frequently send numbers and
 * booleans as strings, so `coerce` (default on) converts those when unambiguous.
 */
export function validateArgs(schema: JsonSchema, input: unknown, opts: { coerce?: boolean } = {}): ValidationResult {
  const errors: string[] = [];
  const coerce = opts.coerce ?? true;
  const value = check(schema, input, '$', errors, coerce);
  return { ok: errors.length === 0, value: (value ?? {}) as Record<string, unknown>, errors };
}

function check(schema: JsonSchema, v: unknown, path: string, errors: string[], coerce: boolean): unknown {
  let val = v;
  switch (schema.type) {
    case 'string':
      if (typeof val === 'number' && coerce) val = String(val);
      if (typeof val !== 'string') { errors.push(`${path}: expected string`); return val; }
      if (schema.minLength !== undefined && val.length < schema.minLength) errors.push(`${path}: must be at least ${schema.minLength} characters`);
      if (schema.maxLength !== undefined && val.length > schema.maxLength) errors.push(`${path}: must be at most ${schema.maxLength} characters`);
      if (schema.enum && !schema.enum.includes(val)) errors.push(`${path}: must be one of ${schema.enum.join(', ')}`);
      return val;
    case 'number':
    case 'integer': {
      if (typeof val === 'string' && coerce && val.trim() !== '' && !Number.isNaN(Number(val))) val = Number(val);
      if (typeof val !== 'number' || Number.isNaN(val)) { errors.push(`${path}: expected ${schema.type}`); return val; }
      if (schema.type === 'integer' && !Number.isInteger(val)) errors.push(`${path}: expected integer`);
      if (schema.minimum !== undefined && val < schema.minimum) errors.push(`${path}: must be >= ${schema.minimum}`);
      if (schema.maximum !== undefined && val > schema.maximum) errors.push(`${path}: must be <= ${schema.maximum}`);
      return val;
    }
    case 'boolean':
      if (coerce && typeof val === 'string') {
        if (val.toLowerCase() === 'true') val = true;
        else if (val.toLowerCase() === 'false') val = false;
      }
      if (typeof val !== 'boolean') errors.push(`${path}: expected boolean`);
      return val;
    case 'array': {
      if (typeof val === 'string' && coerce) {
        try { const p = JSON.parse(val); if (Array.isArray(p)) val = p; } catch { /* fallthrough */ }
      }
      if (!Array.isArray(val)) { errors.push(`${path}: expected array`); return val; }
      return schema.items ? val.map((item, i) => check(schema.items!, item, `${path}[${i}]`, errors, coerce)) : val;
    }
    case 'object': {
      if (typeof val === 'string' && coerce) {
        try { const p = JSON.parse(val); if (p && typeof p === 'object') val = p; } catch { /* fallthrough */ }
      }
      if (!val || typeof val !== 'object' || Array.isArray(val)) { errors.push(`${path}: expected object`); return val; }
      const obj = val as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      const props = schema.properties ?? {};
      for (const req of schema.required ?? []) {
        if (obj[req] === undefined || obj[req] === null) errors.push(`${path}.${req}: required`);
      }
      for (const [k, sub] of Object.entries(props)) {
        if (obj[k] === undefined || obj[k] === null) {
          if (sub.default !== undefined) out[k] = sub.default;
          continue;
        }
        out[k] = check(sub, obj[k], `${path}.${k}`, errors, coerce);
      }
      for (const k of Object.keys(obj)) {
        if (!(k in props)) {
          if (schema.additionalProperties === false) errors.push(`${path}.${k}: unknown argument`);
        }
      }
      return out;
    }
    default:
      return val;
  }
}
