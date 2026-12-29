'use strict';

require('dotenv').config();

const express = require('express');
const mime = require('mime-types');
const crypto = require('crypto');
const path = require('path');
const { pipeline } = require('stream');
const {
  S3Client,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  ListPartsCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
  PutBucketCorsCommand
} = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '64kb' }));

const PORT = Number(process.env.PORT || 3000);
const MAX_UPLOAD_GB = Math.max(1, Number(process.env.MAX_UPLOAD_GB || 10));
const MAX_UPLOAD_BYTES = MAX_UPLOAD_GB * 1024 * 1024 * 1024;
const PART_SIZE_MB = Math.max(5, Number(process.env.CHUNK_SIZE_MB || 16));
const PART_SIZE = PART_SIZE_MB * 1024 * 1024;
const UPLOAD_PASSWORD = process.env.UPLOAD_PASSWORD || '';
const BUCKET = process.env.AWS_S3_BUCKET_NAME || '';
const ENDPOINT = process.env.AWS_ENDPOINT_URL || 'https://t3.storageapi.dev';
const REGION = process.env.AWS_DEFAULT_REGION || 'auto';
const ACCESS_KEY_ID = process.env.AWS_ACCESS_KEY_ID || '';
const SECRET_ACCESS_KEY = process.env.AWS_SECRET_ACCESS_KEY || '';
const CURRENT_KEY = 'rave/current-video.json';
const SESSION_PREFIX = 'rave/sessions/';
const SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const SIGNED_URL_SECONDS = 7 * 24 * 60 * 60;
const allowedExtensions = new Set(['.mkv', '.mp4', '.m4v', '.mov', '.webm', '.avi', '.mpeg', '.mpg']);

const bucketConfigured = Boolean(BUCKET && ACCESS_KEY_ID && SECRET_ACCESS_KEY && ENDPOINT);
const s3 = bucketConfigured ? new S3Client({
  region: REGION,
  endpoint: ENDPOINT,
  credentials: { accessKeyId: ACCESS_KEY_ID, secretAccessKey: SECRET_ACCESS_KEY },
  // Railway's current bucket URLs are virtual-hosted style. Set AWS_S3_URL_STYLE=path
  // only for a bucket whose Credentials tab explicitly says path-style.
  forcePathStyle: String(process.env.AWS_S3_URL_STYLE || '').toLowerCase() === 'path'
}) : null;

function requireBucket(_req, res, next) {
  if (!s3) return res.status(503).json({ error: 'Не настроено подключение к Storage Bucket. Проверь AWS_* переменные Railway.' });
  next();
}

function safeOriginalName(input) {
  return path.basename(String(input || '').replace(/\\/g, '/')).replace(/[\r\n\0]/g, '').slice(0, 240);
}

function contentTypeFor(filename) {
  if (path.extname(filename).toLowerCase() === '.mkv') return 'video/x-matroska';
  return mime.lookup(filename) || 'application/octet-stream';
}

function sessionObjectKey(uploadId) {
  return `${SESSION_PREFIX}${uploadId}.json`;
}

async function getJsonObject(key) {
  try {
    const result = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
    const body = await result.Body.transformToString();
    return JSON.parse(body);
  } catch (error) {
    const status = error.$metadata && error.$metadata.httpStatusCode;
    if (status === 404 || error.name === 'NoSuchKey' || error.name === 'NotFound') return null;
    throw error;
  }
}

async function putJsonObject(key, value) {
  await s3.send(new PutObjectCommand({
    Bucket: BUCKET,
    Key: key,
    Body: JSON.stringify(value),
    ContentType: 'application/json; charset=utf-8',
    CacheControl: 'no-store'
  }));
}

async function listAllParts(session) {
  const parts = [];
  let partNumberMarker;
  do {
    const result = await s3.send(new ListPartsCommand({
      Bucket: BUCKET,
      Key: session.key,
      UploadId: session.multipartUploadId,
      PartNumberMarker: partNumberMarker
    }));
    parts.push(...(result.Parts || []));
    partNumberMarker = result.IsTruncated ? result.NextPartNumberMarker : undefined;
  } while (partNumberMarker !== undefined);
  return parts.sort((a, b) => a.PartNumber - b.PartNumber);
}

async function getUploadSession(uploadId) {
  const session = await getJsonObject(sessionObjectKey(uploadId));
  if (!session || session.uploadId !== uploadId) return null;
  if (Date.now() - Date.parse(session.updatedAt || session.createdAt) > SESSION_MAX_AGE_MS) {
    await s3.send(new AbortMultipartUploadCommand({
      Bucket: BUCKET, Key: session.key, UploadId: session.multipartUploadId
    })).catch(() => {});
    await s3.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: sessionObjectKey(uploadId) }));
    return null;
  }
  return session;
}

function requireUploadPassword(req, res, next) {
  if (!UPLOAD_PASSWORD) return res.status(503).json({ error: 'На сервере не задан UPLOAD_PASSWORD.' });
  const supplied = Buffer.from(req.get('x-upload-password') || '');
  const expected = Buffer.from(UPLOAD_PASSWORD);
  const matches = supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
  if (!matches) return res.status(401).json({ error: 'Неверный пароль для загрузки.' });
  next();
}

function requireUploadId(req, res, next) {
  const id = String(req.params.uploadId || '');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
    return res.status(400).json({ error: 'Некорректный идентификатор загрузки.' });
  }
  req.uploadId = id;
  next();
}

function sessionResponse(session, receivedChunks) {
  return {
    ok: true,
    uploadId: session.uploadId,
    chunkSize: session.partSize,
    totalChunks: session.totalParts,
    receivedChunks,
    filename: session.originalName,
    size: session.size
  };
}

async function getCurrentVideo() {
  return getJsonObject(CURRENT_KEY);
}

app.get('/health', (_req, res) => res.status(200).json({ ok: true, bucketConfigured }));

app.get('/api/status', requireBucket, async (_req, res, next) => {
  try {
    const video = await getCurrentVideo();
    if (!video) return res.json({ ready: false });
    res.json({
      ready: true,
      filename: video.filename,
      size: video.size,
      contentType: video.contentType,
      streamUrl: '/video'
    });
  } catch (error) { next(error); }
});

app.post('/api/uploads/init', requireBucket, requireUploadPassword, async (req, res, next) => {
  try {
    const uploadId = String(req.body && req.body.uploadId || '');
    const originalName = safeOriginalName(req.body && req.body.filename);
    const size = Number(req.body && req.body.size);
    const fingerprint = String(req.body && req.body.fingerprint || '');
    const extension = path.extname(originalName).toLowerCase();

    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(uploadId)) {
      return res.status(400).json({ error: 'Некорректный идентификатор загрузки.' });
    }
    if (!originalName || !allowedExtensions.has(extension)) {
      return res.status(400).json({ error: 'Поддерживаются MKV, MP4, MOV, WEBM и AVI.' });
    }
    if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_UPLOAD_BYTES) {
      return res.status(400).json({ error: `Недопустимый размер файла. Лимит приложения: ${MAX_UPLOAD_GB} ГБ.` });
    }
    if (!/^[a-f0-9]{64}$/i.test(fingerprint)) {
      return res.status(400).json({ error: 'Не удалось проверить файл. Попробуй выбрать его ещё раз.' });
    }

    const existing = await getUploadSession(uploadId);
    if (existing) {
      const sameFile = existing.originalName === originalName && existing.size === size && existing.fingerprint === fingerprint;
      if (!sameFile) return res.status(409).json({ error: 'Этот сеанс принадлежит другому файлу. Выбери файл заново.' });
      const parts = await listAllParts(existing);
      const indexes = parts.map(part => part.PartNumber - 1);
      existing.updatedAt = new Date().toISOString();
      await putJsonObject(sessionObjectKey(uploadId), existing);
      return res.json(sessionResponse(existing, indexes));
    }

    const current = await getCurrentVideo();
    if (current && !req.body.replaceExisting) {
      return res.status(409).json({
        code: 'VIDEO_EXISTS',
        filename: current.filename,
        error: 'В Bucket уже есть видео. Для замены старое видео нужно удалить заранее.'
      });
    }
    if (current && req.body.replaceExisting) {
      await s3.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: current.key }));
      await s3.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: CURRENT_KEY }));
    }

    const totalParts = Math.ceil(size / PART_SIZE);
    if (totalParts > 10000) return res.status(400).json({ error: 'Слишком много частей для S3 Multipart. Увеличь CHUNK_SIZE_MB.' });
    const key = `videos/${uploadId}${extension}`;
    const contentType = contentTypeFor(originalName);
    const created = await s3.send(new CreateMultipartUploadCommand({
      Bucket: BUCKET,
      Key: key,
      ContentType: contentType,
      ContentDisposition: `inline; filename*=UTF-8''${encodeURIComponent(originalName)}`,
      CacheControl: 'private, max-age=3600'
    }));

    const session = {
      uploadId,
      multipartUploadId: created.UploadId,
      key,
      originalName,
      extension,
      contentType,
      size,
      fingerprint,
      partSize: PART_SIZE,
      totalParts,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    await putJsonObject(sessionObjectKey(uploadId), session);
    res.status(201).json(sessionResponse(session, []));
  } catch (error) { next(error); }
});

app.get('/api/uploads/:uploadId', requireBucket, requireUploadPassword, requireUploadId, async (req, res, next) => {
  try {
    const session = await getUploadSession(req.uploadId);
    if (!session) return res.status(404).json({ error: 'Сеанс не найден или истёк. Начни загрузку заново.' });
    const parts = await listAllParts(session);
    res.json(sessionResponse(session, parts.map(part => part.PartNumber - 1)));
  } catch (error) { next(error); }
});

// Return a short-lived URL for each part. Video bytes travel directly from the
// browser to the private bucket, not through the Railway service/container.
app.post('/api/uploads/:uploadId/presign', requireBucket, requireUploadPassword, requireUploadId, async (req, res, next) => {
  try {
    const session = await getUploadSession(req.uploadId);
    if (!session) return res.status(404).json({ error: 'Сеанс загрузки не найден. Начни загрузку заново.' });
    const indexes = req.body && req.body.indices;
    if (!Array.isArray(indexes) || indexes.length < 1 || indexes.length > 40) {
      return res.status(400).json({ error: 'Нужно передать от 1 до 40 номеров частей.' });
    }
    const urls = [];
    for (const index of indexes) {
      if (!Number.isSafeInteger(index) || index < 0 || index >= session.totalParts) {
        return res.status(400).json({ error: 'Некорректный номер части.' });
      }
      const url = await getSignedUrl(s3, new UploadPartCommand({
        Bucket: BUCKET,
        Key: session.key,
        UploadId: session.multipartUploadId,
        PartNumber: index + 1
      }), { expiresIn: 60 * 60 });
      urls.push({ index, url });
    }
    session.updatedAt = new Date().toISOString();
    await putJsonObject(sessionObjectKey(req.uploadId), session);
    res.json({ ok: true, urls });
  } catch (error) { next(error); }
});

app.post('/api/uploads/:uploadId/complete', requireBucket, requireUploadPassword, requireUploadId, async (req, res, next) => {
  try {
    const session = await getUploadSession(req.uploadId);
    if (!session) return res.status(404).json({ error: 'Сеанс загрузки не найден.' });
    const parts = await listAllParts(session);
    if (parts.length !== session.totalParts) {
      return res.status(409).json({
        error: 'Не все части попали в хранилище.',
        receivedChunks: parts.length,
        totalChunks: session.totalParts
      });
    }

    for (let i = 0; i < parts.length; i++) {
      const expectedNumber = i + 1;
      const expectedSize = Math.min(session.partSize, session.size - i * session.partSize);
      if (parts[i].PartNumber !== expectedNumber || parts[i].Size !== expectedSize || !parts[i].ETag) {
        return res.status(409).json({ error: `Часть ${expectedNumber} имеет неверный размер. Повтори загрузку этой части.` });
      }
    }

    const completed = await s3.send(new CompleteMultipartUploadCommand({
      Bucket: BUCKET,
      Key: session.key,
      UploadId: session.multipartUploadId,
      MultipartUpload: {
        Parts: parts.map(part => ({ PartNumber: part.PartNumber, ETag: part.ETag }))
      }
    }));

    const video = {
      key: session.key,
      filename: session.originalName,
      size: session.size,
      contentType: session.contentType,
      etag: completed.ETag || null,
      uploadedAt: new Date().toISOString()
    };
    await putJsonObject(CURRENT_KEY, video);
    await s3.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: sessionObjectKey(req.uploadId) }));
    res.json({ ok: true, filename: video.filename, size: video.size, streamUrl: '/video' });
  } catch (error) { next(error); }
});

function contentDispositionFor(filename) {
  const safeName = safeOriginalName(filename || 'video') || 'video';
  const fallbackName = safeName.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_') || 'video';
  return `inline; filename="${fallbackName}"; filename*=UTF-8''${encodeURIComponent(safeName)}`;
}

function normalizeByteRange(rangeHeader, totalSize) {
  if (!rangeHeader) return null;
  if (!Number.isSafeInteger(totalSize) || totalSize <= 0) return { invalid: true };

  // S3 GetObject supports one byte range. Multiple ranges are deliberately
  // rejected instead of silently transferring the entire multi-GB object.
  const match = /^bytes=(\d*)-(\d*)$/i.exec(String(rangeHeader).trim());
  if (!match || (!match[1] && !match[2])) return { invalid: true };

  let start;
  let end;
  if (!match[1]) {
    const suffixLength = Number(match[2]);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return { invalid: true };
    start = Math.max(totalSize - suffixLength, 0);
    end = totalSize - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Number(match[2]) : totalSize - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= totalSize || end < start) {
      return { invalid: true };
    }
    end = Math.min(end, totalSize - 1);
  }

  return { start, end, header: `bytes=${start}-${end}` };
}

function setVideoHeaders(res, video, object = {}) {
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', object.ContentType || video.contentType || 'application/octet-stream');
  res.setHeader('Content-Disposition', object.ContentDisposition || contentDispositionFor(video.filename));
  res.setHeader('Cache-Control', 'private, no-store, no-transform');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  if (object.ContentLength !== undefined && object.ContentLength !== null) {
    res.setHeader('Content-Length', String(object.ContentLength));
  } else if (Number.isSafeInteger(Number(video.size))) {
    res.setHeader('Content-Length', String(Number(video.size)));
  }
  if (object.ContentRange) res.setHeader('Content-Range', object.ContentRange);
  if (object.ETag) res.setHeader('ETag', object.ETag);
  if (object.LastModified) res.setHeader('Last-Modified', new Date(object.LastModified).toUTCString());

  // These headers are useful to browser-based players and harmless for native clients.
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Range, Accept, Content-Type');
  res.setHeader('Access-Control-Expose-Headers', 'Accept-Ranges, Content-Length, Content-Range, Content-Type, ETag, Last-Modified');
}

app.options('/video', (_req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Range, Accept, Content-Type');
  res.setHeader('Access-Control-Max-Age', '86400');
  return res.status(204).end();
});

app.route('/video')
  .head(requireBucket, async (_req, res, next) => {
    try {
      const video = await getCurrentVideo();
      if (!video) return res.status(404).end();

      const object = await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: video.key }));
      setVideoHeaders(res, video, object);
      return res.status(200).end();
    } catch (error) { next(error); }
  })
  .get(requireBucket, async (req, res, next) => {
    try {
      const video = await getCurrentVideo();
      if (!video) return res.status(404).send('Видео пока не загружено.');

      const totalSize = Number(video.size);
      const range = normalizeByteRange(req.get('range'), totalSize);
      if (range && range.invalid) {
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Content-Range', `bytes */${totalSize}`);
        return res.status(416).end();
      }

      const commandInput = { Bucket: BUCKET, Key: video.key };
      if (range) commandInput.Range = range.header;

      // Stream the requested bytes from S3 through Railway. No full-file buffer
      // is created, so even multi-GB videos do not need to fit in RAM.
      const object = await s3.send(new GetObjectCommand(commandInput));
      setVideoHeaders(res, video, object);

      const upstreamStatus = object.$metadata && object.$metadata.httpStatusCode;
      res.status(range ? 206 : (upstreamStatus === 206 ? 206 : 200));
      if (!object.Body) return res.end();

      pipeline(object.Body, res, (error) => {
        if (error) console.error('Video stream ended with an error:', error.message);
      });
    } catch (error) {
      const status = error.$metadata && error.$metadata.httpStatusCode;
      if (status === 416 || error.name === 'InvalidRange') {
        const video = await getCurrentVideo().catch(() => null);
        if (video) res.setHeader('Content-Range', `bytes */${Number(video.size) || 0}`);
        res.setHeader('Accept-Ranges', 'bytes');
        return res.status(416).end();
      }
      next(error);
    }
  });

app.use('/api', (_req, res) => res.status(404).json({ error: 'API route not found.' }));
app.use(express.static(path.join(__dirname, 'public')));
app.get('*', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.use((error, _req, res, _next) => {
  if (res.headersSent) return;
  console.error(error);
  const status = error.statusCode || error.status || 500;
  if (status === 404 && (error.name === 'NoSuchUpload' || error.name === 'NoSuchKey')) {
    return res.status(404).json({ error: 'Сеанс или объект в Bucket не найден. Начни загрузку заново.' });
  }
  res.status(status >= 400 && status < 500 ? status : 500).json({
    error: status < 500 ? (error.message || 'Ошибка запроса.') : 'Ошибка Storage Bucket. Проверь AWS_* переменные и логи Railway.'
  });
});

async function start() {
  if (!bucketConfigured) {
    console.error('Storage Bucket credentials are missing. Set AWS_ENDPOINT_URL, AWS_DEFAULT_REGION, AWS_S3_BUCKET_NAME, AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY.');
  } else {
    try {
      // Railway Buckets are private. CORS allows browser PUTs only when the
      // browser also has a valid short-lived presigned multipart URL.
      await s3.send(new PutBucketCorsCommand({
        Bucket: BUCKET,
        CORSConfiguration: {
          CORSRules: [{
            AllowedOrigins: ['*'],
            AllowedMethods: ['GET', 'HEAD', 'PUT'],
            AllowedHeaders: ['*'],
            ExposeHeaders: ['ETag'],
            MaxAgeSeconds: 3600
          }]
        }
      }));
      console.log('Storage Bucket CORS configured.');
    } catch (error) {
      console.error('Could not configure bucket CORS automatically. Browser-to-bucket uploads may fail until CORS is configured.', error.message);
    }
  }

  app.listen(PORT, () => {
    console.log(`Video Room (S3) is running on port ${PORT}`);
    console.log(`Bucket configured: ${bucketConfigured}`);
    console.log(`Multipart part size: ${PART_SIZE_MB} MiB`);
    if (!UPLOAD_PASSWORD) console.warn('IMPORTANT: set UPLOAD_PASSWORD before allowing uploads.');
  });
}

start().catch(error => {
  console.error('Startup failed:', error);
  process.exit(1);
});
