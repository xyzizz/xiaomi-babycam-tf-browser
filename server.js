#!/usr/bin/env node
const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const PORT = process.env.PORT ? Number(process.env.PORT) : 8787;
const DEFAULT_ROOT = process.env.CARD_ROOT || '/Volumes/MJ_CAM';

const VIDEO_RE = /^video_(\d+)_\d+_\d+_(\d{14})_(\d{14})\.mp4$/;
const PIC_RE = /^pic_(\d+)_\d+_\d+_(\d{14})_(\d{14})\.bin$/;
const PICI_RE = /^pici_.*\.index$/;
const PICI_RECORD_SIZE = 145;
const PICI_RECORD_BASE = 128;
const PICI_NAME_START = 9;
const PICI_NAME_END = 129;
const PICI_OFFSET_AT = 137;
const OPEN_END_TS = /^19700101/;

function parseTimestamp(ts) {
  const year = Number(ts.slice(0, 4));
  const month = Number(ts.slice(4, 6)) - 1;
  const day = Number(ts.slice(6, 8));
  const hour = Number(ts.slice(8, 10));
  const minute = Number(ts.slice(10, 12));
  const second = Number(ts.slice(12, 14));
  const dt = new Date(year, month, day, hour, minute, second);
  if (Number.isNaN(dt.getTime())) return null;
  return dt;
}

function parseEndTimestamp(ts) {
  if (OPEN_END_TS.test(ts)) {
    return {
      date: null,
      isOpenEnded: true,
      endAt: Number.MAX_SAFE_INTEGER,
      endText: '进行中',
    };
  }
  const dt = parseTimestamp(ts);
  if (!dt) {
    return {
      date: null,
      isOpenEnded: false,
      endAt: 0,
      endText: ts,
    };
  }
  return {
    date: dt,
    isOpenEnded: false,
    endAt: dt.getTime(),
    endText: fmtLocal(dt),
  };
}

function pad2(v) {
  return String(v).padStart(2, '0');
}

function fmtLocal(dt) {
  return `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())} ${pad2(dt.getHours())}:${pad2(dt.getMinutes())}:${pad2(dt.getSeconds())}`;
}

function normalizeRoot(rootRaw) {
  if (!rootRaw || !rootRaw.trim()) return DEFAULT_ROOT;
  return path.resolve(rootRaw.trim());
}

function ensureDirectory(rootDir) {
  try {
    const st = fs.statSync(rootDir);
    if (!st.isDirectory()) {
      const err = new Error(`Not a directory: ${rootDir}`);
      err.statusCode = 400;
      throw err;
    }
  } catch (err) {
    if (!err.statusCode) {
      err.statusCode = 400;
      err.message = `Invalid root directory: ${rootDir}`;
    }
    throw err;
  }
}

function getRootFromUrl(u) {
  return normalizeRoot(u.searchParams.get('root'));
}

function findFirstJpegRange(filePath, maxBytes = 1024 * 1024) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    const length = Math.min(stat.size, maxBytes);
    const buf = Buffer.alloc(length);
    fs.readSync(fd, buf, 0, length, 0);

    let start = -1;
    for (let i = 0; i < length - 2; i += 1) {
      if (buf[i] === 0xff && buf[i + 1] === 0xd8 && buf[i + 2] === 0xff) {
        start = i;
        break;
      }
    }
    if (start < 0) return null;

    let end = -1;
    for (let i = start + 2; i < length - 1; i += 1) {
      if (buf[i] === 0xff && buf[i + 1] === 0xd9) {
        end = i + 1;
        break;
      }
    }
    if (end < 0) return null;

    return { start, end };
  } finally {
    fs.closeSync(fd);
  }
}

function parsePiciFrames(rootDir, entries) {
  const frames = [];
  const dedup = new Set();

  for (const entry of entries) {
    if (!entry.isFile() || entry.name.startsWith('._')) continue;
    if (!PICI_RE.test(entry.name)) continue;

    const indexPath = path.join(rootDir, entry.name);
    const buf = fs.readFileSync(indexPath);
    for (let off = PICI_RECORD_BASE; off + PICI_RECORD_SIZE <= buf.length; off += PICI_RECORD_SIZE) {
      const tsSec = buf.readUInt32LE(off + 4);
      if (tsSec <= 0) continue;

      const nameRaw = buf.subarray(off + PICI_NAME_START, off + PICI_NAME_END);
      const zero = nameRaw.indexOf(0);
      const fileName = nameRaw.subarray(0, zero >= 0 ? zero : nameRaw.length).toString('ascii');
      if (!PIC_RE.test(fileName)) continue;

      const offset = buf.readUInt32LE(off + PICI_OFFSET_AT);
      const id = `${fileName}:${tsSec}:${offset}`;
      if (dedup.has(id)) continue;
      dedup.add(id);

      frames.push({
        id,
        fileName,
        filePath: path.join(rootDir, fileName),
        timestampSec: tsSec,
        timestampMs: tsSec * 1000,
        offset,
      });
    }
  }

  frames.sort((a, b) => {
    if (a.timestampMs !== b.timestampMs) return a.timestampMs - b.timestampMs;
    if (a.fileName !== b.fileName) return a.fileName < b.fileName ? -1 : 1;
    return a.offset - b.offset;
  });

  return frames;
}

function lowerBoundByTs(frames, targetMs) {
  let lo = 0;
  let hi = frames.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (frames[mid].timestampMs < targetMs) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function upperBoundByTs(frames, targetMs) {
  let lo = 0;
  let hi = frames.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (frames[mid].timestampMs <= targetMs) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function findCoverFrameForVideo(frames, video) {
  if (!frames.length) return null;
  const start = video.startAt;
  const end = video.endAt;
  const i = lowerBoundByTs(frames, start);
  const j = upperBoundByTs(frames, end) - 1;
  if (i > j || i >= frames.length || j < 0) return null;

  // Pick a representative frame near the center of this video interval.
  const cappedEnd = end >= Number.MAX_SAFE_INTEGER / 2 ? start + 6 * 60 * 60 * 1000 : end;
  const target = start + Math.floor((Math.max(start, cappedEnd) - start) / 2);
  let k = lowerBoundByTs(frames, target);
  if (k < i) k = i;
  if (k > j) k = j;
  return frames[k];
}

function buildVideoCoverMap(videos, frames) {
  const byId = new Map();
  if (!frames.length || !videos.length) return byId;

  const ordered = [...videos].sort((a, b) => a.startAt - b.startAt);
  let prevFrameKey = null;

  for (const video of ordered) {
    const start = video.startAt;
    const end = video.endAt;
    const i = lowerBoundByTs(frames, start);
    const j = upperBoundByTs(frames, end) - 1;
    if (i > j || i >= frames.length || j < 0) {
      byId.set(video.id, null);
      continue;
    }

    const cappedEnd = end >= Number.MAX_SAFE_INTEGER / 2 ? start + 6 * 60 * 60 * 1000 : end;
    const target = start + Math.floor((Math.max(start, cappedEnd) - start) / 2);
    let k = lowerBoundByTs(frames, target);
    if (k < i) k = i;
    if (k > j) k = j;

    if (prevFrameKey && k === i && i < j) {
      const curKey = `${frames[k].fileName}:${frames[k].offset}:${frames[k].timestampSec}`;
      if (curKey === prevFrameKey) k += 1;
    }

    const picked = frames[k];
    const key = `${picked.fileName}:${picked.offset}:${picked.timestampSec}`;
    prevFrameKey = key;
    byId.set(video.id, picked);
  }

  return byId;
}

function scanCard(rootDir) {
  const entries = fs.readdirSync(rootDir, { withFileTypes: true });
  const videos = [];
  const covers = [];
  const coverFrames = parsePiciFrames(rootDir, entries);

  for (const entry of entries) {
    if (!entry.isFile() || entry.name.startsWith('._')) continue;

    const vm = entry.name.match(VIDEO_RE);
    if (vm) {
      const [, seq, startTs, endTs] = vm;
      const start = parseTimestamp(startTs);
      const endInfo = parseEndTimestamp(endTs);
      if (!start) continue;

      const filePath = path.join(rootDir, entry.name);
      const stat = fs.statSync(filePath);
      const dayKey = `${start.getFullYear()}-${pad2(start.getMonth() + 1)}-${pad2(start.getDate())}`;
      videos.push({
        id: `${seq}-${startTs}`,
        seq: Number(seq),
        fileName: entry.name,
        filePath,
        size: stat.size,
        dayKey,
        startAt: start.getTime(),
        endAt: endInfo.endAt,
        startText: fmtLocal(start),
        endText: endInfo.endText,
        durationSec: endInfo.isOpenEnded ? 0 : Math.max(0, Math.floor((endInfo.endAt - start.getTime()) / 1000)),
        isOpenEnded: endInfo.isOpenEnded,
      });
      continue;
    }

    const pm = entry.name.match(PIC_RE);
    if (pm) {
      const [, seq, startTs, endTs] = pm;
      const start = parseTimestamp(startTs);
      const end = parseTimestamp(endTs);
      if (!start || !end) continue;

      const filePath = path.join(rootDir, entry.name);
      const stat = fs.statSync(filePath);
      const jpeg = findFirstJpegRange(filePath);

      covers.push({
        id: `${seq}-${startTs}`,
        seq: Number(seq),
        fileName: entry.name,
        filePath,
        size: stat.size,
        startAt: start.getTime(),
        endAt: end.getTime(),
        startText: fmtLocal(start),
        endText: fmtLocal(end),
        jpeg,
      });
    }
  }

  videos.sort((a, b) => b.startAt - a.startAt);
  covers.sort((a, b) => b.startAt - a.startAt);

  const days = [...new Set(videos.map((x) => x.dayKey))].sort((a, b) => (a < b ? 1 : -1));
  const videoCoverMap = buildVideoCoverMap(videos, coverFrames);

  return {
    generatedAt: new Date().toISOString(),
    rootDir,
    total: videos.length,
    days,
    videos,
    covers,
    coverFrames,
    coverFrameById: new Map(coverFrames.map((x) => [x.id, x])),
    videoCoverMap,
  };
}

function findCoverForVideo(covers, video) {
  for (const c of covers) {
    const endAt = c.endAt <= 24 * 60 * 60 * 1000 ? Number.MAX_SAFE_INTEGER : c.endAt;
    if (video.startAt >= c.startAt && video.startAt <= endAt) {
      return c;
    }
  }
  return null;
}

const cacheByRoot = new Map();
const CACHE_MS = 10000;

function getData(rootDir) {
  ensureDirectory(rootDir);
  const now = Date.now();
  const hit = cacheByRoot.get(rootDir);
  if (hit && now - hit.cacheAt < CACHE_MS) return hit.data;
  const data = scanCard(rootDir);
  cacheByRoot.set(rootDir, { cacheAt: now, data });
  return data;
}

function sendJson(res, code, body) {
  const text = JSON.stringify(body, null, 2);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
  });
  res.end(text);
}

function sendFile(res, filePath, contentType) {
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`Read file failed: ${err.message}`);
      return;
    }
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': data.length,
      'Cache-Control': 'no-store',
    });
    res.end(data);
  });
}

function streamVideo(req, res, item) {
  const stat = fs.statSync(item.filePath);
  const fileSize = stat.size;
  const range = req.headers.range;

  if (!range) {
    res.writeHead(200, {
      'Content-Type': 'video/mp4',
      'Content-Length': fileSize,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    });
    fs.createReadStream(item.filePath).pipe(res);
    return;
  }

  const m = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!m) {
    res.writeHead(416);
    res.end();
    return;
  }

  const start = m[1] ? Number(m[1]) : 0;
  const end = m[2] ? Number(m[2]) : fileSize - 1;

  if (Number.isNaN(start) || Number.isNaN(end) || start > end || end >= fileSize) {
    res.writeHead(416, { 'Content-Range': `bytes */${fileSize}` });
    res.end();
    return;
  }

  res.writeHead(206, {
    'Content-Range': `bytes ${start}-${end}/${fileSize}`,
    'Accept-Ranges': 'bytes',
    'Content-Length': end - start + 1,
    'Content-Type': 'video/mp4',
    'Cache-Control': 'no-store',
  });

  fs.createReadStream(item.filePath, { start, end }).pipe(res);
}

function locateJpegRangeFromOffset(filePath, offset, maxBytes = 2 * 1024 * 1024) {
  const stat = fs.statSync(filePath);
  if (stat.size < 4) return null;
  const readStart = Math.max(0, Math.min(stat.size - 1, offset - 256));
  const readLen = Math.min(maxBytes, stat.size - readStart);
  if (readLen <= 4) return null;

  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(readLen);
    fs.readSync(fd, buf, 0, readLen, readStart);

    let soi = -1;
    const anchor = Math.max(0, Math.min(readLen - 1, offset - readStart));
    for (let i = anchor; i < readLen - 2; i += 1) {
      if (buf[i] === 0xff && buf[i + 1] === 0xd8 && buf[i + 2] === 0xff) {
        soi = i;
        break;
      }
    }
    if (soi < 0) {
      for (let i = 0; i < anchor && i < readLen - 2; i += 1) {
        if (buf[i] === 0xff && buf[i + 1] === 0xd8 && buf[i + 2] === 0xff) {
          soi = i;
          break;
        }
      }
    }
    if (soi < 0) return null;

    let eoi = -1;
    for (let i = soi + 2; i < readLen - 1; i += 1) {
      if (buf[i] === 0xff && buf[i + 1] === 0xd9) {
        eoi = i + 1;
        break;
      }
    }
    if (eoi < 0) return null;

    return {
      start: readStart + soi,
      end: readStart + eoi,
    };
  } finally {
    fs.closeSync(fd);
  }
}

function streamCover(res, cover) {
  if (!cover) {
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Cover not found' }));
    return;
  }

  let range = null;
  if (Number.isInteger(cover.offset)) {
    range = locateJpegRangeFromOffset(cover.filePath, cover.offset);
  } else if (cover.jpeg) {
    range = {
      start: cover.jpeg.start,
      end: cover.jpeg.end,
    };
  }

  if (!range) {
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Cover data not found' }));
    return;
  }

  const len = range.end - range.start + 1;
  const stream = fs.createReadStream(cover.filePath, {
    start: range.start,
    end: range.end,
  });

  res.writeHead(200, {
    'Content-Type': 'image/jpeg',
    'Content-Length': len,
    'Cache-Control': 'no-store',
  });

  stream.pipe(res);
}

const server = http.createServer((req, res) => {
  try {
    const u = new URL(req.url, `http://${req.headers.host}`);

    if (u.pathname === '/' || u.pathname === '/index.html') {
      return sendFile(res, path.join(__dirname, 'index.html'), 'text/html; charset=utf-8');
    }

    if (u.pathname === '/api/videos') {
      const rootDir = getRootFromUrl(u);
      const data = getData(rootDir);
      const day = u.searchParams.get('day');
      const list = day ? data.videos.filter((x) => x.dayKey === day) : data.videos;
      const rootQ = `root=${encodeURIComponent(data.rootDir)}`;

      return sendJson(res, 200, {
        generatedAt: data.generatedAt,
        rootDir: data.rootDir,
        total: data.total,
        days: data.days,
        count: list.length,
        items: list.map((x) => {
          const cover =
            (data.coverFrames.length ? data.videoCoverMap.get(x.id) || null : null) ||
            (data.coverFrames.length ? null : findCoverForVideo(data.covers, x));
          return {
            id: x.id,
            fileName: x.fileName,
            displayName: `片段 ${String(x.seq).padStart(4, '0')} · ${x.startText} - ${x.endText}`,
            dayKey: x.dayKey,
            startText: x.startText,
            endText: x.endText,
            durationSec: x.durationSec,
            isOpenEnded: x.isOpenEnded,
            size: x.size,
            videoUrl: `/api/video/${encodeURIComponent(x.id)}?${rootQ}`,
            coverUrl: cover ? `/api/cover/${encodeURIComponent(cover.id)}?${rootQ}` : null,
            coverFile: cover ? cover.fileName : null,
            coverTs: cover && cover.timestampSec ? cover.timestampSec : null,
          };
        }),
      });
    }

    if (u.pathname === '/api/refresh') {
      const rootDir = getRootFromUrl(u);
      cacheByRoot.delete(rootDir);
      const data = getData(rootDir);
      return sendJson(res, 200, {
        ok: true,
        rootDir: data.rootDir,
        total: data.total,
        coverFiles: data.covers.length,
        coverFrames: data.coverFrames.length,
        generatedAt: data.generatedAt,
      });
    }

    if (u.pathname.startsWith('/api/video/')) {
      const rootDir = getRootFromUrl(u);
      const id = decodeURIComponent(u.pathname.slice('/api/video/'.length));
      const data = getData(rootDir);
      const item = data.videos.find((x) => x.id === id);
      if (!item) return sendJson(res, 404, { error: 'Video not found' });
      return streamVideo(req, res, item);
    }

    if (u.pathname.startsWith('/api/cover/')) {
      const rootDir = getRootFromUrl(u);
      const id = decodeURIComponent(u.pathname.slice('/api/cover/'.length));
      const data = getData(rootDir);
      const item = data.coverFrameById.get(id) || data.covers.find((x) => x.id === id);
      return streamCover(res, item);
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Not found' }));
  } catch (err) {
    const statusCode = err.statusCode && Number.isInteger(err.statusCode) ? err.statusCode : 500;
    res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: err.message }));
  }
});

server.listen(PORT, () => {
  console.log(`Mijia TF browser running on http://localhost:${PORT}`);
  console.log(`Default card root: ${DEFAULT_ROOT}`);
});
