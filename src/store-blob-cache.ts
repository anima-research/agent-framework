/**
 * The `blobCacheSize` a store the framework opens at `storePath` is opened
 * with (FrameworkConfig.blobCacheSize): the configured count, else
 * `AGENT_FRAMEWORK_BLOB_CACHE_SIZE`, else undefined, which leaves chronicle's
 * own default. A count that isn't a whole number of 0 or more is refused, by
 * where it came from, rather than read around: a typo in the variable would
 * otherwise quietly keep the default it was set to change.
 */
export function storeBlobCacheSize(
  configured: number | undefined,
  env: NodeJS.ProcessEnv = process.env,
): number | undefined {
  if (configured !== undefined) return checkedCount(configured, 'blobCacheSize');
  const raw = env.AGENT_FRAMEWORK_BLOB_CACHE_SIZE?.trim();
  if (!raw) return undefined;
  return checkedCount(/^\d+$/.test(raw) ? Number(raw) : Number.NaN, `AGENT_FRAMEWORK_BLOB_CACHE_SIZE (${JSON.stringify(raw)})`);
}

function checkedCount(value: number, from: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${from} must be a whole number of blobs, 0 or more`);
  }
  return value;
}
