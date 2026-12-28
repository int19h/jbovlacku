import { deserialize, serialize } from "node:v8";
import type { ServiceCheckpoint } from "../../../packages/service/src/checkpoint.ts";
import type { Slices } from "../../../packages/service/src/event-loop.ts";
import type { MaterializedPackages } from "../../../packages/service/src/packages.ts";

/**
 * The private checkpoint is a list of frames. A frame is a length of four bytes
 * and that many bytes, and each frame decodes by itself. So neither side holds
 * the main thread for the whole payload. The order is fixed: the header, the core
 * bytes, one head and its rows for each package field, and the end.
 */
const SCHEMA = 3;
const FRAME_ROWS = 512;
const FRAME_WEIGHT = 256 * 1024;
const CORE_BYTES = 1024 * 1024;
const END = "end";

const FIELD_SET: Record<keyof MaterializedPackages, true> = {
  entries: true,
  searchRafsi: true,
  searchMeta: true,
  searchRafsiClaims: true,
  effectiveDefinitions: true,
  effectiveClaims: true,
  excludedClaims: true,
  searchDefinitions: true,
  searchView: true,
  packages: true,
  packages2: true,
};
const FIELDS = Object.keys(FIELD_SET) as (keyof MaterializedPackages)[];

/** Bounds a frame by its content, because one definition can be very long. */
function weigh(value: unknown): number {
  if (typeof value === "string") return value.length + 4;
  if (value === null || typeof value !== "object") return 8;
  let total = 8;
  if (Array.isArray(value)) for (const item of value) total += weigh(item);
  else
    for (const key in value)
      total += key.length + weigh((value as Record<string, unknown>)[key]);
  return total;
}

function frame(bytes: Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(4 + bytes.length);
  out.writeUInt32LE(bytes.length, 0);
  out.set(bytes, 4);
  return out;
}

export function* encodeFrames(
  binding: string,
  { core, packages }: ServiceCheckpoint,
): Generator<Buffer, void, void> {
  const encode = (value: unknown) => frame(serialize(value));
  yield encode({ schema: SCHEMA, binding, core: core.length });
  for (let at = 0; at < core.length; at += CORE_BYTES)
    yield frame(core.subarray(at, at + CORE_BYTES));
  for (const name of FIELDS) {
    const value = packages[name];
    if (value === null || typeof value !== "object") {
      yield encode([name, "value", value]);
      continue;
    }
    const list = Array.isArray(value);
    const keys = list ? value : Object.keys(value);
    yield encode([name, list ? "list" : "map", keys.length]);
    let rows: unknown[] = [];
    let weight = 0;
    for (let i = 0; i < keys.length; i++) {
      const item = list
        ? value[i]
        : (value as Record<string, unknown>)[keys[i] as string];
      if (!list) rows.push(keys[i]);
      rows.push(item);
      weight += weigh(item);
      if (
        weight >= FRAME_WEIGHT ||
        (i + 1) % FRAME_ROWS === 0 ||
        i + 1 === keys.length
      ) {
        yield encode(rows);
        rows = [];
        weight = 0;
      }
    }
  }
  yield encode(END);
}

/** Splits the byte stream into frames. An incomplete frame is an error. */
async function* readFrames(
  source: AsyncIterable<Buffer>,
): AsyncGenerator<Buffer, void, void> {
  let held: Buffer = Buffer.alloc(0);
  let chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of source) {
    chunks.push(chunk);
    size += chunk.length;
    // Join the chunks only when they complete a frame.
    if (held.length >= 4 && size < 4 + held.readUInt32LE(0)) continue;
    held = Buffer.concat(chunks, size);
    while (held.length >= 4) {
      const end = 4 + held.readUInt32LE(0);
      if (held.length < end) break;
      yield held.subarray(4, end);
      held = held.subarray(end);
    }
    chunks = [held];
    size = held.length;
  }
  if (size) throw new Error("The checkpoint ends inside a frame.");
}

/** Accepts only the exact field order and row counts of the encoder. */
export async function decodeFrames(
  source: AsyncIterable<Buffer>,
  binding: string,
  slices: Slices,
): Promise<ServiceCheckpoint> {
  const frames = readFrames(source);
  const next = async (): Promise<Buffer> => {
    if (slices.over()) await slices.pause();
    const { value, done } = await frames.next();
    if (done) throw new Error("The checkpoint is incomplete.");
    return value;
  };
  const invalid = (what: string): never => {
    throw new Error(`The checkpoint has an invalid ${what}.`);
  };
  try {
    const header = deserialize(await next());
    if (header?.schema !== SCHEMA || header.binding !== binding)
      invalid("binding");
    const core = new Uint8Array(header.core);
    for (let at = 0; at < core.length; ) {
      const bytes = await next();
      if (!bytes.length || at + bytes.length > core.length) invalid("core");
      core.set(bytes, at);
      at += bytes.length;
    }
    const packages: Record<string, unknown> = {};
    for (const name of FIELDS) {
      const [field, kind, value] = deserialize(await next());
      if (field !== name) invalid("field order");
      if (kind === "value") {
        if (value !== undefined) packages[name] = value;
        continue;
      }
      const list: unknown[] = [];
      const map: Record<string, unknown> = {};
      for (let count = 0; count < value; ) {
        const rows = deserialize(await next());
        if (!Array.isArray(rows) || !rows.length) invalid("row");
        if (kind === "list") for (const row of rows) list.push(row);
        else
          for (let i = 0; i < rows.length; i += 2) map[rows[i]] = rows[i + 1];
        count += kind === "list" ? rows.length : rows.length / 2;
        if (count > value) invalid("row count");
      }
      packages[name] = kind === "list" ? list : map;
    }
    if (deserialize(await next()) !== END) invalid("end");
    if (!(await frames.next()).done) invalid("end");
    return { core, packages: packages as unknown as MaterializedPackages };
  } finally {
    await frames.return();
  }
}
