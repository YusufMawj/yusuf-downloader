'use strict';
/*
 * Yusuf Downloader - backend
 * Real media analysis, direct-URL download, and FFmpeg MP3 conversion.
 * No DRM bypass, no platform-protection circumvention.
 */
const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const fsp = require('fs/promises');
const crypto = require('crypto');
const dns = require('dns').promises;
const net = require('net');
const { spawn, execFile } = require('child_process');

// ---------- config ----------
const PORT = process.env.PORT || 3000;
const TMP_DIR = process.env.TMP_DIR || path.join(__dirname, 'tmp');
const UPLOAD_DIR = path.join(TMP_DIR, 'uploads');
const JOB_DIR = path.join(TMP_DIR, 'jobs');
const MAX_UPLOAD_MB = parseInt(process.env.MAX_UPLOAD_MB || '300', 10);
const MAX_DOWNLOAD_MB = parseInt(process.env.MAX_DOWNLOAD_MB || '500', 10);
const JOB_TTL_MS = 30 * 60 * 1000;
const FETCH_TIMEOUT_MS = 20000;
const CONVERT_TIMEOUT_MS = parseInt(process.env.CONVERT_TIMEOUT_MS || String(15 * 60 * 1000), 10);
const ALLOWED_BITRATES = [128, 192, 256, 320];

let FFMPEG = process.env.FFMPEG_PATH || null;
const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe';
if (!FFMPEG) {
  try { FFMPEG = require('ffmpeg-static'); } catch (e) { FFMPEG = null; }
  if (FFMPEG && !fs.existsSync(FFMPEG)) FFMPEG = null;
}
if (!FFMPEG) FFMPEG = 'ffmpeg'; // fall back to system binary

const VIDEO_EXT = ['.mp4', '.webm', '.mov', '.mkv', '.m4v'];
const AUDIO_EXT = ['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.oga', '.flac'];
const MEDIA_EXT = [...VIDEO_EXT, ...AUDIO_EXT];

// ---------- tiny helpers ----------
const jobs = new Map();
const rateBuckets = new Map();

function rateLimit(key, limit, windowMs) {
  const now = Date.now();
  let b = rateBuckets.get(key);
  if (!b || now - b.start > windowMs) { b = { start: now, count: 0 }; rateBuckets.set(key, b); }
  b.count += 1;
  return b.count <= limit;
}

function clientIp(req) {
  return (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || 'unknown';
}

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const p = ip.split('.').map(Number);
    if (p[0] === 10) return true;
    if (p[0] === 127) return true;
    if (p[0] === 0) return true;
    if (p[0] === 169 && p[1] === 254) return true;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
    if (p[0] === 192 && p[1] === 168) return true;
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true;
    if (p[0] === 192 && p[1] === 0 && p[2] === 0) return true;
    if (p[0] === 192 && p[1] === 0 && p[2] === 2) return true;
    if (p[0] === 198 && (p[1] === 18 || p[1] === 19)) return true;
    if (p[0] >= 224) return true; // multicast/reserved/broadcast
    return false;
  }
  if (net.isIPv6(ip)) {
    const n = ip.toLowerCase();
    if (n === '::1' || n === '::') return true;
    if (n.startsWith('fc') || n.startsWith('fd')) return true; // unique local
    if (n.startsWith('fe80')) return true; // link local
    if (n.startsWith('::ffff:')) return isPrivateIp(n.slice(7)); // v4-mapped
    return false;
  }
  return true; // unknown -> block
}

async function assertPublicUrl(urlStr) {
  let u;
  try { u = new URL(urlStr); } catch { throw Object.assign(new Error('invalid_url'), { code: 'invalid_url' }); }
  if (!['http:', 'https:'].includes(u.protocol)) throw Object.assign(new Error('invalid_url'), { code: 'invalid_url' });
  const host = u.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw Object.assign(new Error('forbidden_host'), { code: 'forbidden_host' });
  }
  let addresses;
  if (net.isIP(host)) {
    addresses = [host];
  } else {
    try {
      const res = await dns.lookup(host, { all: true });
      addresses = res.map(r => r.address);
    } catch {
      throw Object.assign(new Error('dns_failed'), { code: 'dns_failed' });
    }
  }
  if (!addresses.length) throw Object.assign(new Error('dns_failed'), { code: 'dns_failed' });
  for (const a of addresses) {
    if (isPrivateIp(a)) throw Object.assign(new Error('forbidden_host'), { code: 'forbidden_host' });
  }
  return u;
}

async function fetchGuarded(urlStr, options = {}, maxRedirects = 4) {
  let current = urlStr;
  for (let i = 0; i <= maxRedirects; i++) {
    const u = await assertPublicUrl(current);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
    let res;
    try {
      res = await fetch(u.toString(), { ...options, redirect: 'manual', signal: ctrl.signal, headers: { 'user-agent': 'YusufDownloader/1.0 (+media utility)', ...(options.headers || {}) } });
    } finally {
      clearTimeout(timer);
    }
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get('location');
      if (!loc) throw Object.assign(new Error('bad_response'), { code: 'bad_response' });
      current = new URL(loc, u).toString();
      continue;
    }
    return { res, finalUrl: u.toString() };
  }
  throw Object.assign(new Error('too_many_redirects'), { code: 'too_many_redirects' });
}

// ---------- providers ----------
function detectProvider(urlStr) {
  let u;
  try { u = new URL(urlStr); } catch { return { provider: 'invalid' }; }
  const h = u.hostname.toLowerCase().replace(/^(www|m)\./, '');
  if (h === 'youtu.be' || h === 'youtube.com' || h.endsWith('.youtube.com') || h === 'youtube-nocookie.com') return { provider: 'youtube', host: h };
  if (h === 'tiktok.com' || h.endsWith('.tiktok.com') || h === 'vm.tiktok.com' || h === 'vt.tiktok.com') return { provider: 'tiktok', host: h };
  if (h === 'instagram.com' || h.endsWith('.instagram.com')) return { provider: 'instagram', host: h };
  if (h === 'facebook.com' || h.endsWith('.facebook.com') || h === 'fb.watch') return { provider: 'facebook', host: h };
  if (h === 'x.com' || h === 'twitter.com' || h.endsWith('.x.com')) return { provider: 'x', host: h };
  if (h === 'vimeo.com' || h.endsWith('.vimeo.com')) return { provider: 'vimeo', host: h };
  if (h === 'soundcloud.com' || h.endsWith('.soundcloud.com')) return { provider: 'soundcloud', host: h };
  if (h === 'dailymotion.com' || h === 'dai.ly') return { provider: 'dailymotion', host: h };
  return { provider: 'direct', host: h };
}

function youtubeVideoId(urlStr) {
  try {
    const u = new URL(urlStr);
    const h = u.hostname.toLowerCase();
    if (h.endsWith('youtu.be')) return u.pathname.slice(1).split('/')[0] || null;
    if (u.pathname === '/watch') return u.searchParams.get('v');
    const m = u.pathname.match(/^\/(shorts|embed|live)\/([\w-]{6,})/);
    if (m) return m[2];
  } catch { }
  return null;
}

async function fetchOembed(endpoint, urlStr) {
  const api = endpoint + (endpoint.includes('?') ? '&' : '?') + 'url=' + encodeURIComponent(urlStr) + '&format=json';
  const { res } = await fetchGuarded(api, { method: 'GET' });
  if (!res.ok) return null;
  try { return await res.json(); } catch { return null; }
}

function extOf(pathname) {
  const e = path.extname(pathname || '').toLowerCase();
  return /^\.[a-z0-9]{1,5}$/.test(e) ? e : '';
}

async function analyzeDirect(urlStr) {
  // HEAD first; fall back to a ranged GET when HEAD is refused.
  let head = null;
  try {
    head = await fetchGuarded(urlStr, { method: 'HEAD' });
  } catch (e) {
    if (e.code) throw e;
    head = null;
  }
  let res = head ? head.res : null;
  let finalUrl = head ? head.finalUrl : urlStr;
  if (!res || res.status === 405 || res.status === 501 || res.status === 403) {
    const g = await fetchGuarded(urlStr, { method: 'GET', headers: { range: 'bytes=0-0' } });
    res = g.res; finalUrl = g.finalUrl;
  }
  if (!res.ok && res.status !== 206) {
    throw Object.assign(new Error('remote_' + res.status), { code: 'remote_error', status: res.status });
  }
  const type = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const len = parseInt(res.headers.get('content-length') || '', 10);
  const size = Number.isFinite(len) ? len : null;
  const rangeLen = (() => {
    const cr = res.headers.get('content-range');
    if (cr) { const m = cr.match(/\/(\d+)\s*$/); if (m) return parseInt(m[1], 10); }
    return null;
  })();
  const totalSize = rangeLen || size;
  const pathname = new URL(finalUrl).pathname;
  const ext = extOf(pathname);
  let kind = null;
  if (type.startsWith('video/')) kind = 'video';
  else if (type.startsWith('audio/')) kind = 'audio';
  else if (MEDIA_EXT.includes(ext)) kind = VIDEO_EXT.includes(ext) ? 'video' : 'audio';
  const looksMedia = !!kind;
  if (res.body) { try { res.body.cancel(); } catch { } }
  if (!looksMedia) {
    return { provider: 'direct', direct: false, reachable: true, contentType: type || null, reason: 'not_media' };
  }
  const filename = decodeURIComponent(path.basename(pathname) || ('media' + (ext || '')));
  return {
    provider: 'direct', direct: true, reachable: true, kind,
    title: filename, contentType: type || null, size: totalSize,
    ext: ext || null, finalUrl,
    downloadable: true,
  };
}

// ---------- ffprobe ----------
function ffprobe(file) {
  return new Promise((resolve) => {
    execFile(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], { timeout: 30000 }, (err, stdout) => {
      if (err) return resolve(null);
      try { resolve(JSON.parse(stdout)); } catch { resolve(null); }
    });
  });
}

// ---------- jobs ----------
function newJob(type, extra = {}) {
  const id = crypto.randomBytes(12).toString('hex');
  const job = { id, type, status: 'queued', progress: 0, createdAt: Date.now(), ...extra };
  jobs.set(id, job);
  return job;
}

function jobView(job) {
  return {
    id: job.id, type: job.type, status: job.status, progress: job.progress,
    error: job.error || null, fileName: job.outName || null,
    size: job.outSize || null, bitrate: job.bitrate || null,
    downloadUrl: job.status === 'done' ? `/api/jobs/${job.id}/download` : null,
  };
}

function setJobFile(job, filePath, outName) {
  job.outPath = filePath; job.outName = outName;
  try { job.outSize = fs.statSync(filePath).size; } catch { }
  job.status = 'done'; job.progress = 100;
}

function failJob(job, code) {
  job.status = 'failed'; job.error = code;
}

async function convertToMp3(job, inputPath, bitrate) {
  const out = path.join(JOB_DIR, job.id + '.mp3');
  const info = await ffprobe(inputPath);
  if (!info || !info.streams || !info.streams.some(s => s.codec_type === 'audio')) {
    failJob(job, 'no_audio_stream');
    return;
  }
  const duration = info.format && info.format.duration ? parseFloat(info.format.duration) : null;
  const args = ['-hide_banner', '-nostdin', '-y', '-i', inputPath, '-vn', '-map', 'a:0', '-codec:a', 'libmp3lame', '-b:a', bitrate + 'k', '-progress', 'pipe:1', out];
  await new Promise((resolve) => {
    const p = spawn(FFMPEG, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let settled = false;
    const done = () => { if (!settled) { settled = true; resolve(); } };
    const killTimer = setTimeout(() => { try { p.kill('SIGKILL'); } catch { } failJob(job, 'timeout'); done(); }, CONVERT_TIMEOUT_MS);
    p.stdout.on('data', (d) => {
      const s = d.toString();
      const m = s.match(/out_time_us=(\d+)/g) || s.match(/out_time_ms=(\d+)/g);
      if (m && duration) {
        const last = m[m.length - 1].match(/(\d+)/);
        if (last) {
          let us = parseInt(last[1], 10);
          if (s.includes('out_time_ms=')) us = us; // ffmpeg -progress emits microseconds despite the _ms name
          job.progress = Math.max(1, Math.min(99, Math.round((us / 1e6 / duration) * 100)));
        }
      }
    });
    p.stderr.on('data', () => { });
    p.on('error', () => { clearTimeout(killTimer); failJob(job, 'ffmpeg_missing'); done(); });
    p.on('close', (code) => {
      clearTimeout(killTimer);
      if (job.status === 'failed') return done();
      if (code === 0 && fs.existsSync(out) && fs.statSync(out).size > 0) {
        const base = (job.srcName || 'audio').replace(/\.[^.]+$/, '') || 'audio';
        setJobFile(job, out, base + '-' + bitrate + 'kbps.mp3');
      } else {
        failJob(job, 'conversion_failed');
      }
      done();
    });
  });
}

async function downloadDirect(job, urlStr) {
  const tmpOut = path.join(JOB_DIR, job.id + '.bin');
  try {
    const { res, finalUrl } = await fetchGuarded(urlStr, { method: 'GET' });
    if (!res.ok) { failJob(job, 'remote_' + res.status); return; }
    const type = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const ext = extOf(new URL(finalUrl).pathname);
    const isMedia = type.startsWith('video/') || type.startsWith('audio/') || MEDIA_EXT.includes(ext);
    if (!isMedia && type && type !== 'application/octet-stream') { failJob(job, 'not_media'); return; }
    const maxBytes = MAX_DOWNLOAD_MB * 1024 * 1024;
    const cl = parseInt(res.headers.get('content-length') || '', 10);
    if (Number.isFinite(cl) && cl > maxBytes) { failJob(job, 'too_large'); return; }
    let received = 0;
    const ws = fs.createWriteStream(tmpOut);
    const reader = res.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.length;
      if (received > maxBytes) { try { await reader.cancel(); } catch { } ws.destroy(); failJob(job, 'too_large'); await fsp.rm(tmpOut, { force: true }); return; }
      if (Number.isFinite(cl) && cl > 0) job.progress = Math.max(1, Math.min(99, Math.round(received / cl * 100)));
      if (!ws.write(Buffer.from(value))) await new Promise(r => ws.once('drain', r));
    }
    await new Promise(r => ws.end(r));
    const name = job.srcName || decodeURIComponent(path.basename(new URL(finalUrl).pathname) || 'download');
    setJobFile(job, tmpOut, name);
  } catch (e) {
    await fsp.rm(tmpOut, { force: true }).catch(() => { });
    failJob(job, e.code || 'download_failed');
  }
}

// ---------- cleanup sweeper ----------
async function sweep() {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (now - job.createdAt > JOB_TTL_MS) {
      if (job.outPath) await fsp.rm(job.outPath, { force: true }).catch(() => { });
      if (job.inputPath) await fsp.rm(job.inputPath, { force: true }).catch(() => { });
      jobs.delete(id);
    }
  }
  for (const [k, b] of rateBuckets) if (now - b.start > 3600e3) rateBuckets.delete(k);
}

// ---------- app ----------
async function main() {
  await fsp.mkdir(UPLOAD_DIR, { recursive: true });
  await fsp.mkdir(JOB_DIR, { recursive: true });
  setInterval(sweep, 5 * 60 * 1000).unref();

  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('X-Frame-Options', 'DENY');
    res.set('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    next();
  });
  app.use(express.json({ limit: '256kb' }));

  const upload = multer({
    dest: UPLOAD_DIR,
    limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024, files: 1 },
  });

  app.post('/api/media/analyze', async (req, res) => {
    if (!rateLimit('an:' + clientIp(req), 30, 60e3)) return res.status(429).json({ error: 'rate_limited' });
    const url = String((req.body || {}).url || '').trim();
    if (!url || url.length > 2048) return res.status(400).json({ error: 'invalid_url' });
    const det = detectProvider(url);
    try {
      if (det.provider === 'invalid') return res.status(400).json({ error: 'invalid_url' });
      if (det.provider === 'youtube') {
        const vid = youtubeVideoId(url);
        const meta = await fetchOembed('https://www.youtube.com/oembed', vid ? `https://www.youtube.com/watch?v=${vid}` : url);
        return res.json({
          provider: 'youtube', recognized: true, downloadable: false,
          title: meta ? meta.title : null,
          author: meta ? meta.author_name : null,
          thumbnail: meta ? meta.thumbnail_url : (vid ? `https://i.ytimg.com/vi/${vid}/hqdefault.jpg` : null),
          embedUrl: vid ? `https://www.youtube-nocookie.com/embed/${vid}` : null,
          videoId: vid,
          policy: 'youtube_no_direct_download',
        });
      }
      if (det.provider === 'tiktok') {
        const meta = await fetchOembed('https://www.tiktok.com/oembed', url);
        return res.json({
          provider: 'tiktok', recognized: true, downloadable: false,
          title: meta ? meta.title : null,
          author: meta ? meta.author_name : null,
          thumbnail: meta ? meta.thumbnail_url : null,
          policy: 'tiktok_creator_permission_required',
        });
      }
      if (['instagram', 'facebook', 'x', 'vimeo', 'soundcloud', 'dailymotion'].includes(det.provider)) {
        return res.json({ provider: det.provider, recognized: true, downloadable: false, policy: 'platform_not_integrated' });
      }
      // direct URL
      const info = await analyzeDirect(url);
      return res.json(info);
    } catch (e) {
      const code = e.code || 'analyze_failed';
      const status = code === 'forbidden_host' || code === 'invalid_url' ? 400 : 502;
      return res.status(status).json({ error: code, provider: det.provider });
    }
  });

  app.post('/api/media/download', async (req, res) => {
    if (!rateLimit('dl:' + clientIp(req), 10, 3600e3)) return res.status(429).json({ error: 'rate_limited' });
    const url = String((req.body || {}).url || '').trim();
    if (!url || url.length > 2048) return res.status(400).json({ error: 'invalid_url' });
    const det = detectProvider(url);
    if (det.provider !== 'direct') return res.status(400).json({ error: 'provider_not_downloadable', provider: det.provider });
    try { await assertPublicUrl(url); } catch (e) { return res.status(400).json({ error: e.code || 'invalid_url' }); }
    const job = newJob('download');
    job.status = 'downloading';
    downloadDirect(job, url);
    res.json(jobView(job));
  });

  app.post('/api/media/convert', upload.single('file'), async (req, res) => {
    if (!rateLimit('cv:' + clientIp(req), 10, 3600e3)) {
      if (req.file) await fsp.rm(req.file.path, { force: true }).catch(() => { });
      return res.status(429).json({ error: 'rate_limited' });
    }
    const bitrate = parseInt(String((req.body || {}).bitrate || '192'), 10);
    if (!ALLOWED_BITRATES.includes(bitrate)) {
      if (req.file) await fsp.rm(req.file.path, { force: true }).catch(() => { });
      return res.status(400).json({ error: 'invalid_bitrate' });
    }
    if (!req.file) return res.status(400).json({ error: 'no_file' });
    const orig = String(req.file.originalname || 'upload');
    const ext = extOf(orig);
    if (!MEDIA_EXT.includes(ext)) {
      await fsp.rm(req.file.path, { force: true }).catch(() => { });
      return res.status(400).json({ error: 'unsupported_format' });
    }
    const job = newJob('convert', { bitrate, srcName: orig, inputPath: req.file.path });
    job.status = 'converting';
    convertToMp3(job, req.file.path, bitrate).finally(() => {
      fsp.rm(req.file.path, { force: true }).catch(() => { });
    });
    res.json(jobView(job));
  });

  app.get('/api/jobs/:id', (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: 'not_found' });
    res.json(jobView(job));
  });

  app.get('/api/jobs/:id/download', (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job || job.status !== 'done' || !job.outPath || !fs.existsSync(job.outPath)) {
      return res.status(404).json({ error: 'not_found' });
    }
    res.set('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(job.outName || 'download')}`);
    res.set('Content-Length', String(job.outSize || fs.statSync(job.outPath).size));
    fs.createReadStream(job.outPath).pipe(res);
  });

  app.delete('/api/jobs/:id', async (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: 'not_found' });
    if (job.outPath) await fsp.rm(job.outPath, { force: true }).catch(() => { });
    if (job.inputPath) await fsp.rm(job.inputPath, { force: true }).catch(() => { });
    jobs.delete(req.params.id);
    res.json({ deleted: true });
  });

  app.use(express.static(path.join(__dirname, 'public'), { maxAge: '1h', index: 'index.html' }));
  app.use((req, res) => res.status(404).json({ error: 'not_found' }));
  app.use((err, req, res, next) => {
    if (err && err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'too_large' });
    res.status(500).json({ error: 'server_error' });
  });

  app.listen(PORT, () => console.log('Yusuf Downloader listening on :' + PORT));
}

main().catch(e => { console.error(e); process.exit(1); });
