'use strict';

require('dotenv').config();

const express = require('express');
const mime = require('mime-types');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

const PORT = Number(process.env.PORT || 3000);
const VIDEO_DIR = path.resolve(process.env.VIDEO_DIR || path.join(__dirname, 'data'));
const TEMP_DIR = path.join(VIDEO_DIR, 'tmp');
const MAX_UPLOAD_GB = Math.max(1, Number(process.env.MAX_UPLOAD_GB || 100));
const MAX_UPLOAD_BYTES = MAX_UPLOAD_GB * 1024 * 1024 * 1024;
const CHUNK_SIZE = Math.max(1, Number(process.env.CHUNK_SIZE_MB || 4)) * 1024 * 1024;
const UPLOAD_PASSWORD = process.env.UPLOAD_PASSWORD || 'change-this-password';
const META_PATH = path.join(VIDEO_DIR, 'current-video.json');
const SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

fs.mkdirSync(TEMP_DIR, { recursive: true });

const allowedExtensions = new Set([
  '.mkv', '.mp4', '.m4v', '.mov', '.webm', '.avi', '.mpeg', '.mpg', '.m4v'
]);
const activeChunks = new Set();

function readJson(filePath) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); }
  catch { return null; }
}

function writeJsonAtomic(filePath, value) {
  const tempPath = `${filePath}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(value, null, 2));
  fs.renameSync(tempPath, filePath);
}

function readMetadata() {
  const value = readJson(META_PATH);
  if (!value || typeof value.filename !== 'string') return null;
  return value;
}

function writeMetadata(metadata) {
  writeJsonAtomic(META_PATH, metadata);
}

function getVideoContentType(filename, fallback) {
  const ext = path.extname(filename).toLowerCase();
  if (ext === '.mkv') return 'video/x-matroska';
  return mime.lookup(ext) || fallback || 'application/octet-stream';
}

function getStoredVideo() {
  const meta = readMetadata();
  if (!meta) return null;
  const fullPath = path.join(VIDEO_DIR, meta.filename);
  try {
    const stat = fs.statSync(fullPath);
    if (!stat.isFile()) return null;
    return { ...meta, fullPath, size: stat.size, stat };
  } catch {
    return null;
  }
}

function safeOriginalName(input) {
  return path.basename(String(input || '').replace(/\\/g, '/')).slice(0, 240);
}

function getSessionPaths(uploadId) {
  const dir = path.join(TEMP_DIR, uploadId);
  return {
    dir,
    metadata: path.join(dir, 'upload.json'),
    file: path.join(dir, 'upload.part')
  };
}

function readSession(uploadId) {
  const paths = getSessionPaths(uploadId);
  const metadata = readJson(paths.metadata);
  if (!metadata || metadata.uploadId !== uploadId) return null;
  return { ...metadata, ...paths };
}

function requireUploadPassword(req, res, next) {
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

function sessionResponse(session) {
  return {
    ok: true,
    uploadId: session.uploadId,
    chunkSize: session.chunkSize,
    totalChunks: session.totalChunks,
    receivedChunks: session.receivedChunks,
    filename: session.originalName,
    size: session.size
  };
}

function cleanupExpiredSessions() {
  const now = Date.now();
  for (const entry of fs.readdirSync(TEMP_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(TEMP_DIR, entry.name);
    const metadata = readJson(path.join(dir, 'upload.json'));
    const updatedAt = Date.parse(metadata && metadata.updatedAt || metadata && metadata.createdAt || 0);
    if (!metadata || !Number.isFinite(updatedAt) || now - updatedAt > SESSION_MAX_AGE_MS) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

cleanupExpiredSessions();

app.get('/health', (_req, res) => res.status(200).json({ ok: true }));

app.get('/api/status', (_req, res) => {
  const video = getStoredVideo();
  if (!video) return res.json({ ready: false });
  res.json({
    ready: true,
    filename: video.originalName,
    size: video.size,
    contentType: video.contentType,
    streamUrl: '/video'
  });
});

// Start or resume an upload. The browser reuses the same UUID after a refresh
// and sends a small fingerprint so a different file cannot resume the session.
app.post('/api/uploads/init', requireUploadPassword, express.json({ limit: '32kb' }), (req, res) => {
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
    return res.status(400).json({ error: `Недопустимый размер файла. Лимит: ${MAX_UPLOAD_GB} ГБ.` });
  }
  if (!/^[a-f0-9]{64}$/i.test(fingerprint)) {
    return res.status(400).json({ error: 'Не удалось проверить файл. Попробуй выбрать его ещё раз.' });
  }

  const paths = getSessionPaths(uploadId);
  const existing = readSession(uploadId);
  if (existing) {
    const sameFile = existing.originalName === originalName && existing.size === size && existing.fingerprint === fingerprint;
    if (!sameFile) return res.status(409).json({ error: 'Этот сеанс загрузки принадлежит другому файлу. Выбери файл заново.' });
    existing.updatedAt = new Date().toISOString();
    writeJsonAtomic(existing.metadata, {
      uploadId: existing.uploadId,
      originalName: existing.originalName,
      extension: existing.extension,
      size: existing.size,
      fingerprint: existing.fingerprint,
      chunkSize: existing.chunkSize,
      totalChunks: existing.totalChunks,
      receivedChunks: existing.receivedChunks,
      createdAt: existing.createdAt,
      updatedAt: existing.updatedAt
    });
    return res.json(sessionResponse(existing));
  }

  if (fs.existsSync(paths.dir)) fs.rmSync(paths.dir, { recursive: true, force: true });
  fs.mkdirSync(paths.dir, { recursive: false });
  const totalChunks = Math.ceil(size / CHUNK_SIZE);
  const fd = fs.openSync(paths.file, 'wx');
  try {
    // Sparse pre-sized file: chunks are written directly at their final offsets.
    fs.ftruncateSync(fd, size);
  } finally {
    fs.closeSync(fd);
  }

  const session = {
    uploadId,
    originalName,
    extension,
    size,
    fingerprint,
    chunkSize: CHUNK_SIZE,
    totalChunks,
    receivedChunks: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
  writeJsonAtomic(paths.metadata, session);
  res.status(201).json(sessionResponse({ ...session, ...paths }));
});

app.get('/api/uploads/:uploadId', requireUploadPassword, requireUploadId, (req, res) => {
  const session = readSession(req.uploadId);
  if (!session) return res.status(404).json({ error: 'Сеанс загрузки не найден. Начни загрузку заново.' });
  res.json(sessionResponse(session));
});

// Each request contains only one bounded chunk, not the whole multi-GB video.
app.put('/api/uploads/:uploadId/chunks/:index', requireUploadPassword, requireUploadId,
  express.raw({ type: 'application/octet-stream', limit: `${CHUNK_SIZE}b` }), async (req, res, next) => {
    const session = readSession(req.uploadId);
    if (!session) return res.status(404).json({ error: 'Сеанс загрузки не найден. Начни загрузку заново.' });

    const index = Number(req.params.index);
    if (!Number.isSafeInteger(index) || index < 0 || index >= session.totalChunks) {
      return res.status(400).json({ error: 'Некорректный номер части.' });
    }
    const start = index * session.chunkSize;
    const expectedLength = Math.min(session.chunkSize, session.size - start);
    const contentRange = req.get('content-range') || '';
    const expectedRange = `bytes ${start}-${start + expectedLength - 1}/${session.size}`;
    if (contentRange !== expectedRange) return res.status(400).json({ error: 'Диапазон части не совпадает с ожидаемым.' });
    if (!Buffer.isBuffer(req.body) || req.body.length !== expectedLength) {
      return res.status(400).json({ error: 'Размер полученной части не совпадает с ожидаемым. Повтори загрузку.' });
    }

    if (session.receivedChunks.includes(index)) return res.json({ ok: true, alreadyReceived: true, index });
    const lockKey = `${req.uploadId}:${index}`;
    if (activeChunks.has(lockKey)) return res.status(409).json({ error: 'Эта часть уже загружается. Повтори запрос через несколько секунд.' });
    activeChunks.add(lockKey);

    let handle;
    try {
      handle = await fs.promises.open(session.file, 'r+');
      let written = 0;
      while (written < req.body.length) {
        const result = await handle.write(req.body, written, req.body.length - written, start + written);
        if (result.bytesWritten <= 0) throw new Error('Не удалось записать часть файла на диск.');
        written += result.bytesWritten;
      }
      await handle.sync();
      await handle.close();
      handle = null;

      const latest = readSession(req.uploadId);
      if (!latest) return res.status(404).json({ error: 'Сеанс загрузки не найден.' });
      if (!latest.receivedChunks.includes(index)) latest.receivedChunks.push(index);
      latest.receivedChunks.sort((a, b) => a - b);
      latest.updatedAt = new Date().toISOString();
      writeJsonAtomic(latest.metadata, {
        uploadId: latest.uploadId,
        originalName: latest.originalName,
        extension: latest.extension,
        size: latest.size,
        fingerprint: latest.fingerprint,
        chunkSize: latest.chunkSize,
        totalChunks: latest.totalChunks,
        receivedChunks: latest.receivedChunks,
        createdAt: latest.createdAt,
        updatedAt: latest.updatedAt
      });
      res.json({ ok: true, index, receivedChunks: latest.receivedChunks.length, totalChunks: latest.totalChunks });
    } catch (error) {
      next(error);
    } finally {
      if (handle) await handle.close().catch(() => {});
      activeChunks.delete(lockKey);
    }
  }
);

app.post('/api/uploads/:uploadId/complete', requireUploadPassword, requireUploadId, async (req, res, next) => {
  const session = readSession(req.uploadId);
  if (!session) return res.status(404).json({ error: 'Сеанс загрузки не найден. Начни загрузку заново.' });
  if (session.receivedChunks.length !== session.totalChunks) {
    return res.status(409).json({
      error: 'Не все части загружены.',
      receivedChunks: session.receivedChunks.length,
      totalChunks: session.totalChunks
    });
  }

  try {
    const partialStat = await fs.promises.stat(session.file);
    if (partialStat.size !== session.size) return res.status(409).json({ error: 'Размер собранного файла не совпадает с исходным.' });

    const finalFilename = `video${session.extension}`;
    const finalPath = path.join(VIDEO_DIR, finalFilename);
    const oldVideo = getStoredVideo();
    const backupPath = oldVideo ? path.join(session.dir, `previous-${crypto.randomUUID()}${path.extname(oldVideo.filename)}`) : null;
    let oldMoved = false;
    let newMoved = false;

    try {
      if (oldVideo) {
        await fs.promises.rename(oldVideo.fullPath, backupPath);
        oldMoved = true;
      }
      await fs.promises.rename(session.file, finalPath);
      newMoved = true;
      writeMetadata({
        filename: finalFilename,
        originalName: session.originalName,
        contentType: getVideoContentType(finalFilename)
      });
    } catch (error) {
      if (newMoved) await fs.promises.unlink(finalPath).catch(() => {});
      if (oldMoved) await fs.promises.rename(backupPath, oldVideo.fullPath).catch(() => {});
      throw error;
    }

    await fs.promises.rm(session.dir, { recursive: true, force: true });
    const video = getStoredVideo();
    res.json({ ok: true, filename: video.originalName, size: video.size, streamUrl: '/video' });
  } catch (error) {
    next(error);
  }
});

// Stream only the requested byte range. No full-file buffering or transcoding.
app.route('/video').get((req, res) => {
  const video = getStoredVideo();
  if (!video) return res.status(404).send('Видео пока не загружено.');

  const fileSize = video.size;
  const range = req.headers.range;
  res.setHeader('Content-Type', getVideoContentType(video.filename, video.contentType));
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(video.originalName)}`);

  if (!range) {
    res.setHeader('Content-Length', fileSize);
    return fs.createReadStream(video.fullPath).pipe(res);
  }

  const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  if (!match || (!match[1] && !match[2])) {
    res.setHeader('Content-Range', `bytes */${fileSize}`);
    return res.status(416).end();
  }

  let start;
  let end;
  if (!match[1]) {
    const suffixLength = Number(match[2]);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      res.setHeader('Content-Range', `bytes */${fileSize}`);
      return res.status(416).end();
    }
    start = Math.max(fileSize - suffixLength, 0);
    end = fileSize - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Number(match[2]) : fileSize - 1;
  }

  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= fileSize || start > end) {
    res.setHeader('Content-Range', `bytes */${fileSize}`);
    return res.status(416).end();
  }
  end = Math.min(end, fileSize - 1);
  res.status(206);
  res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
  res.setHeader('Content-Length', end - start + 1);
  fs.createReadStream(video.fullPath, { start, end }).pipe(res);
}).head('/video', (_req, res) => {
  const video = getStoredVideo();
  if (!video) return res.status(404).end();
  res.setHeader('Content-Type', getVideoContentType(video.filename, video.contentType));
  res.setHeader('Content-Length', video.size);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'no-store');
  res.end();
});

app.use('/api', (_req, res) => res.status(404).json({ error: 'API route not found.' }));
app.use(express.static(path.join(__dirname, 'public')));
app.get('*', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.use((error, _req, res, _next) => {
  if (res.headersSent) return;
  const status = error.status || error.statusCode || 500;
  if (status === 413) return res.status(413).json({ error: 'Слишком большая часть загрузки. Уменьши CHUNK_SIZE_MB.' });
  if (status === 400 && error.type === 'entity.parse.failed') return res.status(400).json({ error: 'Некорректные данные запроса.' });
  console.error(error);
  res.status(status >= 400 && status < 600 ? status : 500).json({ error: status < 500 ? error.message : 'Внутренняя ошибка сервера.' });
});

app.listen(PORT, () => {
  console.log(`Video Room is running on port ${PORT}`);
  console.log(`Video storage: ${VIDEO_DIR}`);
  if (UPLOAD_PASSWORD === 'change-this-password') {
    console.warn('IMPORTANT: set a unique UPLOAD_PASSWORD before exposing this app to the internet.');
  }
});
