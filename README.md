# VIDEO ROOM 3.0 — Railway Storage Bucket edition

Minimal Node.js app for hosting one large video file. It accepts MKV and common video containers, uploads the file directly from the browser to a private Railway S3-compatible Bucket using resumable multipart uploads, and serves `/video` by redirecting to a fresh presigned S3 URL. No transcoding and no multi-GB buffering or disk staging on the Railway service.

## Important design details

- GitHub stores only this code. The actual video is stored in Railway Bucket.
- Browser uploads parts directly to the Bucket using short-lived presigned `UploadPart` URLs. Video bytes do not pass through the Railway app, avoiding app memory/disk use and service egress for the upload path.
- The server stores only small JSON session metadata in the Bucket and uses S3 `ListParts` to resume an interrupted upload after a page refresh or a server redeploy.
- S3 multipart uploads require each non-final part to be at least 5 MiB. Set `CHUNK_SIZE_MB=16` (recommended); do not leave the old 4 MiB setting.
- `/video` redirects to a freshly signed `GetObject` URL. The Bucket remains private. The redirect URL is temporary (7 days), while `/video` remains the stable share link. Range streaming is handled by the S3 object endpoint after the redirect.
- Browser upload requires Bucket CORS. The server attempts to configure CORS at startup using the Bucket's read/write credentials. It allows browser PUT/GET/HEAD from any origin; the bucket is still private and uploads still require the password-protected server to issue a signed URL.
- The published `/video` route is intentionally available to anyone who knows the site URL. Do not upload private or confidential videos.

## Railway setup

1. Keep the existing Railway service and GitHub repository. Replace the project files with this version, preserving the `public/index.html` path.
2. In the Railway Bucket's **Credentials** tab, use **Add to Service** and select the existing `Zelenoi` service with **AWS SDK (Generic)** and **Read and write**.
3. In `Zelenoi → Variables`, confirm these variables exist (values must remain secret):
   - `AWS_ENDPOINT_URL`
   - `AWS_DEFAULT_REGION`
   - `AWS_S3_BUCKET_NAME`
   - `AWS_ACCESS_KEY_ID`
   - `AWS_SECRET_ACCESS_KEY`
4. Keep or set the app variables:
   - `UPLOAD_PASSWORD` — a long, unique upload password.
   - `MAX_UPLOAD_GB=10` — application-side maximum. The Free plan Bucket workspace cap is 10 GB total, so leave room for metadata/other objects; for a single ~7 GB video this is sufficient if the workspace has no other Bucket data.
   - `CHUNK_SIZE_MB=16` — required recommended part size (5 MiB minimum for every non-final S3 multipart part).
   - `VIDEO_DIR` is no longer used; it can remain, but the app will not write video data to `/data`.
5. Do not delete `zelenoi-volume` yet. This version does not use the Volume, but keep it until the new deploy and first video playback are verified.
6. Commit and push. Railway should build and deploy automatically. Check `/health`; it returns `bucketConfigured: true` if the five required AWS variables were present at process startup.
7. Open the site, choose the MKV, enter `UPLOAD_PASSWORD`, and upload. The app will display progress and can resume by selecting the same file again after an interruption.
8. Copy `https://<your-service-domain>/video` and try it in Rave. The URL is stable; it redirects to a temporary signed object URL.

## Replacing a video

The Bucket free-plan storage cap is 10 GB across the workspace. To make room for a replacement, the UI asks for confirmation and deletes the currently published object before starting the new upload. The old video will therefore be unavailable during the replacement upload. Do not confirm unless that is acceptable.

## Pricing / limits

Railway currently bills Bucket storage at $0.015 per GB-month. On the Free plan, up to 10 GB-month is available and the cost counts against the workspace's $5 monthly resource credit. Bucket S3 API operations and Bucket egress are free. The direct browser-to-Bucket upload avoids sending the multi-GB payload through the Railway service. The Bucket capacity is a workspace-wide limit, not a promise of unlimited free storage. Review the current Railway Bucket billing page before storing the file long-term.

Official docs:
- https://docs.railway.com/storage-buckets
- https://docs.railway.com/storage-buckets/uploading-serving
- https://docs.railway.com/storage-buckets/billing

## Local development

Node.js 18+ is required.

```bash
npm install
cp .env.example .env
# Fill the AWS_* values and UPLOAD_PASSWORD in .env
npm start
```

The object store must support the S3 API operations for multipart uploads, presigned URLs, CORS, and object reads.
