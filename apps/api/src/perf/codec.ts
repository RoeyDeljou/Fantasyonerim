/**
 * JSON codec for in-memory state that goes into the boot snapshot (perf/snapshot.ts): plain JSON plus Date, Map,
 * Set and Buffer, tagged so they come back as the same types. Functions, promises and class instances other than
 * those are not state: `encode` refuses them (`CodecError`), so a value that can't be restored faithfully is never
 * half-restored — the caller skips it.
 */
export class CodecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CodecError';
  }
}

const TAGS = new Set(['$date', '$map', '$set', '$buf', '$obj']);

export function encode(value: unknown): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new CodecError('non-finite number');
    return value;
  }
  if (value === undefined) return null;
  if (typeof value !== 'object') throw new CodecError(`unsupported ${typeof value}`);
  if (value instanceof Date) return { $date: value.toISOString() };
  if (Buffer.isBuffer(value)) return { $buf: value.toString('base64') };
  if (value instanceof Map) return { $map: [...value].map(([k, v]) => [encode(k), encode(v)]) };
  if (value instanceof Set) return { $set: [...value].map(encode) };
  if (Array.isArray(value)) return value.map(encode);
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new CodecError(
      `unsupported object ${(value as { constructor?: { name?: string } }).constructor?.name ?? '?'}`,
    );
  }
  const out: Record<string, unknown> = {};
  let tagged = false;
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined) continue;
    if (typeof v === 'function') throw new CodecError('function');
    if (TAGS.has(k)) tagged = true;
    out[k] = encode(v);
  }
  // An object that happens to use a tag name as a key is wrapped, so it never decodes as a Date/Map/…
  return tagged ? { $obj: out } : out;
}

export function decode(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(decode);
  const o = value as Record<string, unknown>;
  const keys = Object.keys(o);
  if (keys.length === 1) {
    const [k] = keys;
    const v = o[k ?? ''];
    if (k === '$date' && typeof v === 'string') return new Date(v);
    if (k === '$buf' && typeof v === 'string') return Buffer.from(v, 'base64');
    if (k === '$map' && Array.isArray(v)) {
      return new Map(
        v.map((pair: unknown) => {
          if (!Array.isArray(pair) || pair.length !== 2) throw new CodecError('bad map entry');
          return [decode(pair[0]), decode(pair[1])] as const;
        }),
      );
    }
    if (k === '$set' && Array.isArray(v)) return new Set(v.map(decode));
    if (k === '$obj' && typeof v === 'object' && v !== null) {
      return Object.fromEntries(Object.entries(v).map(([kk, vv]) => [kk, decode(vv)]));
    }
  }
  return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, decode(v)]));
}

/** encode, or undefined when the value isn't plain state. */
export function tryEncode(value: unknown): unknown {
  try {
    return encode(value);
  } catch (err) {
    if (err instanceof CodecError) return undefined;
    throw err;
  }
}
