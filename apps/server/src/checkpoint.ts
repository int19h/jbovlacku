import { createHash, randomUUID } from "node:crypto";
import { link, open, readFile, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";
import {
  checkpointBindingKey,
  parseCheckpointBinding,
  type CheckpointBinding,
  type CheckpointStore,
  type ServiceCheckpoint,
} from "../../../packages/service/src/checkpoint.ts";
import { Slices } from "../../../packages/service/src/event-loop.ts";
import { decodeFrames, encodeFrames } from "./checkpoint-frames.ts";
import {
  durableDirectory,
  syncDirectory,
  type CheckpointPin,
} from "./storage.ts";

const currentFile = /^evaluation-v3-[a-f0-9]{64}\.bin\.gz$/;
/** Files of earlier formats. The store never reads them, only removes them. */
const earlierFile =
  /^evaluation-(?:[a-f0-9]{64}\.json|v2-[a-f0-9]{64}\.bin)\.gz$/;
const MAX_COMPRESSED_BYTES = 256 * 1024 * 1024;
const MAX_PAYLOAD_BYTES = 768 * 1024 * 1024;
const pendingFile = /^\.evaluation-pending-[a-f0-9-]{36}$/;
const CHUNK_BYTES = 1024 * 1024;
/** The bytes in parts, so that no step works on the whole file. */
function* chunksOf(bytes: Buffer): Generator<Buffer, void, void> {
  for (let at = 0; at < bytes.length; at += CHUNK_BYTES)
    yield bytes.subarray(at, at + CHUNK_BYTES);
}
async function hash(bytes: Buffer, slices: Slices): Promise<string> {
  const digest = createHash("sha256");
  for (const chunk of chunksOf(bytes)) {
    digest.update(chunk);
    await slices.pause();
  }
  return digest.digest("hex");
}
const bindingBytes = checkpointBindingKey;

export interface CheckpointPins {
  checkpointPin(): CheckpointPin | null;
  pinCheckpoint(binding: CheckpointBinding, pin: CheckpointPin): boolean;
}

/** SQLite pins private cache bytes independently of the file contents. */
export class FileCheckpointStore implements CheckpointStore {
  private pending: Promise<void> = Promise.resolve();
  private initialized?: Promise<void>;
  constructor(
    private directory: string,
    private pins: CheckpointPins,
  ) {}
  private async initialize(): Promise<void> {
    this.initialized ??= (async () => {
      await durableDirectory(this.directory);
      await this.clean();
    })();
    return this.initialized;
  }
  private async clean(): Promise<void> {
    const retained = this.pins.checkpointPin()?.file;
    for (const name of await readdir(this.directory)) {
      if (
        name !== retained &&
        (currentFile.test(name) ||
          earlierFile.test(name) ||
          pendingFile.test(name))
      )
        await unlink(join(this.directory, name));
    }
  }
  async latestBinding(): Promise<CheckpointBinding | null> {
    try {
      const pin = this.pins.checkpointPin();
      return pin ? parseCheckpointBinding(pin.binding) : null;
    } catch {
      return null;
    }
  }
  async load(binding: CheckpointBinding): Promise<ServiceCheckpoint | null> {
    try {
      await this.initialize();
      const pin = this.pins.checkpointPin();
      const expected = bindingBytes(binding);
      if (
        !pin ||
        pin.binding !== expected ||
        !currentFile.test(pin.file) ||
        !/^[a-f0-9]{64}$/.test(pin.hash)
      )
        return null;
      const bytes = await readFile(join(this.directory, pin.file));
      const slices = new Slices();
      if (
        bytes.length > MAX_COMPRESSED_BYTES ||
        (await hash(bytes, slices)) !== pin.hash
      )
        return null;
      let size = 0;
      return await pipeline(
        Readable.from(chunksOf(bytes)),
        createGunzip({ chunkSize: CHUNK_BYTES }),
        async function* (decoded: AsyncIterable<Buffer>) {
          for await (const chunk of decoded) {
            size += chunk.length;
            if (size > MAX_PAYLOAD_BYTES)
              throw new Error("The checkpoint exceeds its limit.");
            yield chunk;
          }
        },
        (limited: AsyncIterable<Buffer>) =>
          decodeFrames(limited, expected, slices),
      );
    } catch {
      // A missing, damaged, or stale cache always returns to ordinary evaluation.
      return null;
    }
  }
  save(binding: CheckpointBinding, payload: ServiceCheckpoint): Promise<void> {
    const operation = this.pending.then(() => this.write(binding, payload));
    this.pending = operation.catch(() => {});
    return operation;
  }
  private async write(
    binding: CheckpointBinding,
    payload: ServiceCheckpoint,
  ): Promise<void> {
    await this.initialize();
    const expected = bindingBytes(binding);
    const temporary = join(
      this.directory,
      `.evaluation-pending-${randomUUID()}`,
    );
    let created = false;
    let target = "";
    let name = "";
    try {
      const file = await open(temporary, "wx", 0o600);
      const slices = new Slices();
      const digests = createHash("sha256");
      let size = 0;
      let compressed = 0;
      try {
        await pipeline(
          async function* () {
            for (const frame of encodeFrames(expected, payload)) {
              size += frame.length;
              if (size > MAX_PAYLOAD_BYTES)
                throw new Error(
                  "The checkpoint payload exceeds its local cache limit.",
                );
              yield frame;
              if (slices.over()) await slices.pause();
            }
          },
          createGzip({ level: 1, chunkSize: CHUNK_BYTES }),
          async (output: AsyncIterable<Buffer>) => {
            for await (const chunk of output) {
              compressed += chunk.length;
              if (compressed > MAX_COMPRESSED_BYTES)
                throw new Error(
                  "The compressed checkpoint exceeds its local cache limit.",
                );
              digests.update(chunk);
              await file.writeFile(chunk);
            }
          },
        );
        await file.sync();
      } finally {
        await file.close();
      }
      const digest = digests.digest("hex");
      name = `evaluation-v3-${digest}.bin.gz`;
      target = join(this.directory, name);
      try {
        await link(temporary, target);
        created = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if ((await hash(await readFile(target), slices)) !== digest)
          throw new Error("Checkpoint cache collision.");
      }
      await unlink(temporary);
      await syncDirectory(this.directory);
      const committed = this.pins.pinCheckpoint(binding, {
        binding: expected,
        hash: digest,
        file: name,
      });
      if (!committed) {
        if (created && this.pins.checkpointPin()?.file !== name)
          await unlink(target);
        return;
      }
      await this.clean();
      await syncDirectory(this.directory);
    } catch (error) {
      await unlink(temporary).catch(() => {});
      // A failed file write or pin transaction preserves the last pinned file.
      if (created && this.pins.checkpointPin()?.file !== name)
        await unlink(target).catch(() => {});
      throw error;
    }
  }
}
