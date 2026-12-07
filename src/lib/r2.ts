import {
  S3Client,
  ListObjectsV2Command,
  DeleteObjectsCommand,
  CopyObjectCommand,
  DeleteObjectCommand,
  PutObjectCommand,
  GetObjectCommand,
  ListBucketsCommand,
} from "@aws-sdk/client-s3";

const R2_ACCOUNT_ID = process.env.R2_ACCOUNT_ID;
const R2_ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID;
const R2_SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY;

if (!R2_ACCOUNT_ID || !R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY) {
  throw new Error(
    "Missing required environment variables: R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY. " +
    "Please copy .env.example to .env.local and fill in your Cloudflare R2 credentials."
  );
}

export const r2Client = new S3Client({
  region: "auto",
  endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: R2_ACCESS_KEY_ID,
    secretAccessKey: R2_SECRET_ACCESS_KEY,
  },
});

export interface R2File {
  key: string;
  size: number;
  lastModified: string;
  etag?: string;
}

export interface R2Bucket {
  name: string;
  creationDate?: string;
}

export async function listBuckets(): Promise<R2Bucket[]> {
  const command = new ListBucketsCommand({});
  const response = await r2Client.send(command);
  return (response.Buckets || []).map((b) => ({
    name: b.Name!,
    creationDate: b.CreationDate?.toISOString(),
  }));
}

export async function listFiles(
  bucket: string,
  prefix?: string,
  continuationToken?: string
): Promise<{ files: R2File[]; folders: string[]; nextToken?: string; totalFiles: number }> {
  const command = new ListObjectsV2Command({
    Bucket: bucket,
    Prefix: prefix || undefined,
    Delimiter: "/",
    ContinuationToken: continuationToken || undefined,
    MaxKeys: 100,
  });

  const response = await r2Client.send(command);

  const files: R2File[] = (response.Contents || [])
    .filter((obj) => obj.Key !== prefix) // exclude the folder placeholder itself
    .map((obj) => ({
      key: obj.Key!,
      size: obj.Size || 0,
      lastModified: obj.LastModified?.toISOString() || "",
      etag: obj.ETag,
    }));

  const folders: string[] = (response.CommonPrefixes || []).map(
    (p) => p.Prefix!
  );

  return {
    files,
    folders,
    nextToken: response.NextContinuationToken,
    totalFiles: response.KeyCount || 0,
  };
}

export async function deleteFiles(bucket: string, keys: string[]): Promise<void> {
  if (keys.length === 0) return;

  // S3 DeleteObjects supports max 1000 keys per request
  const batches: string[][] = [];
  for (let i = 0; i < keys.length; i += 1000) {
    batches.push(keys.slice(i, i + 1000));
  }

  try {
    for (const batch of batches) {
      const command = new DeleteObjectsCommand({
        Bucket: bucket,
        Delete: {
          Objects: batch.map((key) => ({ Key: key })),
          Quiet: true,
        },
      });
      await r2Client.send(command);
    }
  } finally {
    clearStatsCache(bucket);
  }
}

export async function renameFile(
  bucket: string,
  oldKey: string,
  newKey: string
): Promise<void> {
  // Copy to new key then delete old
  const copyCommand = new CopyObjectCommand({
    Bucket: bucket,
    CopySource: `${bucket}/${encodeURIComponent(oldKey).replace(/%2F/g, "/")}`,
    Key: newKey,
  });
  try {
    await r2Client.send(copyCommand);

    const deleteCommand = new DeleteObjectCommand({
      Bucket: bucket,
      Key: oldKey,
    });
    await r2Client.send(deleteCommand);
  } finally {
    clearStatsCache(bucket);
  }
}

export async function uploadFile(
  bucket: string,
  key: string,
  body: Buffer | Uint8Array,
  contentType?: string
): Promise<void> {
  const command = new PutObjectCommand({
    Bucket: bucket,
    Key: key,
    Body: body,
    ContentType: contentType,
  });
  await r2Client.send(command);
  clearStatsCache(bucket);
}

export interface SizeCount {
  totalSize: number;
  fileCount: number;
}

export interface PrefixStats extends SizeCount {
  prefix: string;
  folders: Record<string, SizeCount>; // immediate child folder prefix -> stats
}

// shortcut: in-memory, per server instance; move to KV/Redis if you run several instances.
const STATS_TTL_MS = 60_000;
const statsCache = new Map<string, { at: number; promise: Promise<PrefixStats> }>();

export function clearStatsCache(bucket: string) {
  // bucket names can't contain "/", so this prefix match is exact
  for (const key of statsCache.keys()) {
    if (key.startsWith(`${bucket}/`)) statsCache.delete(key);
  }
}

// Caches the promise so concurrent requests for the same prefix share one listing.
export function getPrefixStats(bucket: string, prefix: string): Promise<PrefixStats> {
  const key = `${bucket}/${prefix}`;
  const hit = statsCache.get(key);
  if (hit && Date.now() - hit.at < STATS_TTL_MS) return hit.promise;

  const promise = computePrefixStats(bucket, prefix);
  statsCache.set(key, { at: Date.now(), promise });
  promise.catch(() => statsCache.delete(key));
  return promise;
}

// One listing pass gives both the prefix total and every child folder's total.
async function computePrefixStats(bucket: string, prefix: string): Promise<PrefixStats> {
  const stats: PrefixStats = { prefix, totalSize: 0, fileCount: 0, folders: {} };
  let continuationToken: string | undefined;

  do {
    const command = new ListObjectsV2Command({
      Bucket: bucket,
      Prefix: prefix || undefined,
      ContinuationToken: continuationToken,
      MaxKeys: 1000,
    });
    const response = await r2Client.send(command);
    for (const obj of response.Contents || []) {
      const size = obj.Size || 0;
      stats.totalSize += size;
      stats.fileCount++;

      const rest = obj.Key!.slice(prefix.length);
      const slash = rest.indexOf("/");
      if (slash >= 0) {
        const folder = prefix + rest.slice(0, slash + 1);
        const f = (stats.folders[folder] ??= { totalSize: 0, fileCount: 0 });
        f.totalSize += size;
        f.fileCount++;
      }
    }
    continuationToken = response.NextContinuationToken;
  } while (continuationToken);

  return stats;
}

export async function getFileContent(
  bucket: string,
  key: string
): Promise<{ body: ReadableStream; contentType?: string }> {
  const command = new GetObjectCommand({
    Bucket: bucket,
    Key: key,
  });
  const response = await r2Client.send(command);
  return {
    body: response.Body!.transformToWebStream(),
    contentType: response.ContentType,
  };
}
