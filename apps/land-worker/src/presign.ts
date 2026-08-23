import { AwsClient } from "aws4fetch";

/**
 * Presigned R2 URLs.
 *
 * Bulk bytes never flow through the Worker (spec §2.3) — proxying hundreds of
 * megabytes would burn request time and CPU for no benefit — so clients get a
 * short-lived signed URL and talk to R2 directly.
 *
 * aws4fetch rather than @aws-sdk/client-s3: it is dependency-free and built on
 * fetch + SubtleCrypto, which is exactly what a Worker has. The AWS SDK pulls a
 * large dependency tree in for one signature.
 *
 * Callers MUST validate the key with isSignableKey() before calling this. A
 * signed URL for an arbitrary key is a write primitive into the entire bucket.
 */

export async function presign(env: Env, key: string, method: "GET" | "PUT"): Promise<string> {
  const client = new AwsClient({
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    service: "s3",
    region: "auto",
  });

  const ttl = env.PRESIGN_TTL_SECONDS;
  const endpoint = new URL(
    `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/land-records/${key}`,
  );
  endpoint.searchParams.set("X-Amz-Expires", ttl);

  const signed = await client.sign(new Request(endpoint, { method }), {
    aws: { signQuery: true },
  });
  return signed.url;
}
