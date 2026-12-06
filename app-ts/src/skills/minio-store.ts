import { Readable } from "node:stream";
import type { MinioConnection } from "../infra/minio.js";
import type { SkillZipStore } from "./manager.js";

/**
 * MinIO-backed skill zip store (skills/{uid}/{skill_id}.zip in the shared
 * bucket). The connection is built by infra/minio and injected by the
 * composition root; null connection = no endpoint configured → the skills
 * subsystem degrades to disabled.
 */
export function createSkillZipStore(minio: MinioConnection | null): SkillZipStore | null {
  if (!minio) return null;
  const client = minio.client;
  const bucket = minio.bucket;

  return {
    async put(key, data, contentType) {
      await client.putObject(bucket, key, Readable.from(data), data.length, { contentType });
    },
    async get(key) {
      const stream = await client.getObject(bucket, key);
      const chunks: Buffer[] = [];
      for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
      }
      return Buffer.concat(chunks);
    },
    async remove(key) {
      await client.removeObject(bucket, key);
    },
  };
}
