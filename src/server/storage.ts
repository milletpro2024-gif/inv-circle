/**
 * Private object storage behind short-lived signed URLs.
 * - "s3": any S3-compatible private bucket (AWS S3, Cloudflare R2, MinIO…) with presigned PUT/GET
 * - "local": development only; files under .data/storage, served via HMAC-signed app routes
 */
import fs from "node:fs/promises";
import path from "node:path";
import { signToken, verifyToken } from "./crypto";

export interface PresignedUpload {
  url: string;
  method: "PUT";
  headers: Record<string, string>;
  expiresIn: number;
}

export interface StorageDriver {
  name: "local" | "s3";
  presignUpload(key: string, mimeType: string, sizeBytes: number): Promise<PresignedUpload>;
  presignDownload(key: string, filename: string, mimeType: string, ttlSeconds?: number): Promise<string>;
  read(key: string): Promise<Buffer>;
}

const LOCAL_ROOT = path.resolve(/*turbopackIgnore: true*/ process.env.LOCAL_STORAGE_DIR || ".data/storage"); // dev-only driver

function safeKey(key: string): string {
  if (!/^[a-zA-Z0-9/_\-.]+$/.test(key) || key.includes("..")) throw new Error("Invalid storage key");
  return key;
}

const local: StorageDriver = {
  name: "local",
  async presignUpload(key, mimeType, sizeBytes) {
    const t = signToken({ k: safeKey(key), m: mimeType, s: sizeBytes, op: "put" }, 600, "storage");
    return { url: `/api/v1/storage/object?t=${encodeURIComponent(t)}`, method: "PUT", headers: { "Content-Type": mimeType }, expiresIn: 600 };
  },
  async presignDownload(key, filename, mimeType, ttl = 300) {
    const t = signToken({ k: safeKey(key), f: filename, m: mimeType, op: "get" }, ttl, "storage");
    return `/api/v1/storage/object?t=${encodeURIComponent(t)}`;
  },
  async read(key) {
    return fs.readFile(path.join(LOCAL_ROOT, safeKey(key)));
  },
};

export async function localWrite(key: string, data: Buffer) {
  const p = path.join(LOCAL_ROOT, safeKey(key));
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, data);
}

export function verifyLocalToken(t: string) {
  return verifyToken<{ k: string; m: string; s?: number; f?: string; op: "put" | "get" }>(t, "storage");
}

async function s3Client() {
  const { S3Client } = await import("@aws-sdk/client-s3");
  return new S3Client({
    region: process.env.S3_REGION || "auto",
    endpoint: process.env.S3_ENDPOINT || undefined,
    forcePathStyle: !!process.env.S3_ENDPOINT,
    credentials: { accessKeyId: process.env.S3_ACCESS_KEY_ID!, secretAccessKey: process.env.S3_SECRET_ACCESS_KEY! },
  });
}

const s3: StorageDriver = {
  name: "s3",
  async presignUpload(key, mimeType, sizeBytes) {
    const { PutObjectCommand } = await import("@aws-sdk/client-s3");
    const { getSignedUrl } = await import("@aws-sdk/s3-request-presigner");
    const url = await getSignedUrl(await s3Client(), new PutObjectCommand({ Bucket: process.env.S3_BUCKET!, Key: safeKey(key), ContentType: mimeType, ContentLength: sizeBytes }), { expiresIn: 600 });
    return { url, method: "PUT", headers: { "Content-Type": mimeType }, expiresIn: 600 };
  },
  async presignDownload(key, filename, mimeType, ttl = 300) {
    const { GetObjectCommand } = await import("@aws-sdk/client-s3");
    const { getSignedUrl } = await import("@aws-sdk/s3-request-presigner");
    return getSignedUrl(
      await s3Client(),
      new GetObjectCommand({ Bucket: process.env.S3_BUCKET!, Key: safeKey(key), ResponseContentDisposition: `attachment; filename="${filename.replace(/"/g, "")}"`, ResponseContentType: mimeType }),
      { expiresIn: ttl },
    );
  },
  async read(key) {
    const { GetObjectCommand } = await import("@aws-sdk/client-s3");
    const res = await (await s3Client()).send(new GetObjectCommand({ Bucket: process.env.S3_BUCKET!, Key: safeKey(key) }));
    return Buffer.from(await res.Body!.transformToByteArray());
  },
};

export function storage(): StorageDriver {
  if (process.env.STORAGE_DRIVER === "s3") return s3;
  if (process.env.NODE_ENV === "production" && process.env.IC_ALLOW_LOCAL_STORAGE !== "true") {
    throw new Error("Configure STORAGE_DRIVER=s3 in production: local disk is ephemeral on serverless hosts.");
  }
  return local;
}
