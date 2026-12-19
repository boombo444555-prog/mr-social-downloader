import express from 'express';
import helmet from 'helmet';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, readdir, stat, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const app = express();
const port = Number(process.env.PORT || 3000);
const ytdlp = process.env.YTDLP_PATH || 'yt-dlp';
const python = process.env.PYTHON_PATH || 'python3';
const allowedHosts = (process.env.ALLOWED_HOSTS || 'tiktok.com,instagram.com,facebook.com,fb.watch,twitter.com,x.com,pinterest.com,pin.it,reddit.com,redd.it,threads.net')
  .split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
const rateLimitMax = Number(process.env.RATE_LIMIT_MAX || 8);
const rateWindowMs = Number(process.env.RATE_LIMIT_WINDOW_MS || 60000);
const requests = new Map();
const downloadProgress = new Map();
const dirname = path.dirname(fileURLToPath(import.meta.url));

app.disable('x-powered-by');
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(express.json({ limit: '16kb' }));
app.use(express.static(path.join(dirname, '..', 'public')));

function keyFor(req) {
  return process.env.TRUST_PROXY === '1'
    ? String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0].trim()
    : req.socket.remoteAddress || 'unknown';
}
function limit(req, res, next) {
  const now = Date.now();
  const key = keyFor(req);
  const recent = (requests.get(key) || []).filter(t => now - t < rateWindowMs);
  if (recent.length >= rateLimitMax) {
    res.set('Retry-After', String(Math.ceil(rateWindowMs / 1000)));
    return res.status(429).json({ error: 'Too many requests. Please try again shortly.' });
  }
  recent.push(now);
  requests.set(key, recent);
  next();
}
function validateUrl(value) {
  let parsed;
  try { parsed = new URL(value); } catch { throw new Error('Please enter a valid video link.'); }
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Only HTTP and HTTPS links are supported.');
  if (parsed.username || parsed.password) throw new Error('Links containing credentials are not allowed.');
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  if (!allowedHosts.some(domain => host === domain || host.endsWith('.' + domain))) {
    throw new Error('This platform is not enabled yet.');
  }
  return parsed.toString();
}

app.get('/api/health', (_req, res) => res.json({ ok: true, service: 'MR Downloader' }));

app.get('/api/progress/:id', (req, res) => {
  const item = downloadProgress.get(req.params.id);
  if (!item) return res.status(404).json({ error: 'Progress session not found.' });
  res.set('Cache-Control', 'no-store').json(item);
});

app.post('/api/download', limit, async (req, res) => {
  let url;
  try { url = validateUrl(req.body?.url); }
  catch (error) { return res.status(400).json({ error: error.message }); }

  // Generate a session ID on the server when the client does not provide one.
  const suppliedRequestId = req.body?.requestId;
  const requestId = suppliedRequestId ? String(suppliedRequestId) : randomUUID();
  if (suppliedRequestId && !/^[a-zA-Z0-9-]{8,80}$/.test(requestId)) return res.status(400).json({ error: 'Invalid download session.' });
  const setProgress = (stage, percent = null, message = '') => downloadProgress.set(requestId, { stage, percent, message, updatedAt: Date.now() });
  const now = Date.now();
  for (const [id, item] of downloadProgress) if (now - item.updatedAt > 15 * 60 * 1000) downloadProgress.delete(id);
  setProgress('starting', 0, 'Preparing your download…');

  let tempDir;
  let child;
  const cleanupTemp = async () => {
    if (tempDir) {
      const dir = tempDir;
      tempDir = null;
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  };

  // Run yt-dlp and FFmpeg with a timeout, while stopping work if the client disconnects.
  const runProcess = (command, args, timeoutMs, onProgress = () => {}) => new Promise((resolve, reject) => {
    let stderr = '';
    let timedOut = false;
    const proc = spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    child = proc;
    proc.stderr.on('data', chunk => {
      const text = chunk.toString();
      if (stderr.length < 12000) stderr += text;
      onProgress(text);
    });
    const timeout = setTimeout(() => {
      timedOut = true;
      proc.kill('SIGKILL');
    }, timeoutMs);
    const onResponseClose = () => {
      if (!res.writableEnded && proc.exitCode === null) proc.kill('SIGTERM');
    };
    res.once('close', onResponseClose);
    proc.once('error', error => {
      clearTimeout(timeout);
      res.off('close', onResponseClose);
      if (child === proc) child = null;
      reject(error);
    });
    proc.once('close', code => {
      clearTimeout(timeout);
      res.off('close', onResponseClose);
      if (child === proc) child = null;
      resolve({ code, stderr, timedOut });
    });
  });

  try {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'mr-downloader-'));
    const sourceTemplate = path.join(tempDir, 'source.%(ext)s');
    const downloadTimeout = Number(process.env.DOWNLOAD_TIMEOUT_MS || 180000);

    const instagramStoryMatch = url.match(/^https?:\/\/(?:www\.)?instagram\.com\/stories\/([A-Za-z0-9_.]+)\/([0-9]+)/i);
    const instagramPostMatch = url.match(/^https?:\/\/(?:www\.)?instagram\.com\/(?:p|reel|tv)\/([A-Za-z0-9_-]+)/i);
    const instagramProfileMatch = url.match(/^https?:\/\/(?:www\.)?instagram\.com\/([A-Za-z0-9_.]+)\/?(?:\?.*)?$/i);
    const reservedInstagramPaths = new Set(['stories', 'explore', 'accounts', 'direct', 'reels', 'p', 'reel', 'tv']);
    const instagramHighlightsMatch = instagramProfileMatch && !reservedInstagramPaths.has(instagramProfileMatch[1].toLowerCase()) ? instagramProfileMatch : null;
    const instagramMatch = instagramStoryMatch || instagramPostMatch || instagramHighlightsMatch;
    let sourceFile = null;
    let instagramMedia = [];
    let download = null;

    // Try public Instagram posts and Reels without credentials or browser cookies.
    if (instagramMatch) {
      setProgress('downloading', null, 'Trying the public Instagram downloader…');
      const instagram = await runProcess(python, [path.join(dirname, 'instagram.py'), url, tempDir], downloadTimeout);
      if (res.destroyed) { await cleanupTemp(); return; }
      if (instagram.timedOut) {
        setProgress('failed', null, 'The Instagram download took too long.');
        await cleanupTemp();
        return res.status(504).json({ error: 'The Instagram download took too long. Please try again.' });
      }
      if (instagram.code !== 0 && (instagramStoryMatch || instagramHighlightsMatch)) {
        await cleanupTemp();
        const sessionRequired = /INSTAGRAM_SESSION_REQUIRED|INSTAGRAM_SESSION_CONFIG_INCOMPLETE/.test(instagram.stderr);
        const invalidSession = /INSTAGRAM_SESSION_INVALID/.test(instagram.stderr);
        const storyUnavailable = /INSTAGRAM_STORY_NOT_FOUND_OR_EXPIRED/.test(instagram.stderr);
        const highlightsEmpty = /INSTAGRAM_HIGHLIGHTS_EMPTY/.test(instagram.stderr);
        const isHighlights = Boolean(instagramHighlightsMatch);
        setProgress('failed', null, isHighlights ? 'Instagram Highlights download failed.' : 'Instagram Story download failed.');
        const contentName = isHighlights ? 'Instagram Highlights' : 'Instagram Stories';
        return res.status(422).json({ error: sessionRequired ? contentName + ' require an authenticated Instagram session. Add IG_USERNAME and IG_SESSION_B64 in Render environment variables.' : invalidSession ? 'The configured Instagram session is invalid or expired. Refresh it and update Render.' : storyUnavailable ? 'This Instagram Story is no longer available or could not be found.' : highlightsEmpty ? 'No downloadable Instagram Highlights were found on this profile.' : 'Could not download this Instagram content. It may be unavailable or Instagram may be temporarily blocking access.' });
      }
      if (instagram.code === 0) {
        const entries = await readdir(tempDir, { withFileTypes: true });
        instagramMedia = entries.filter(entry => entry.isFile() && /\.(jpe?g|png|webp|mp4|m4v|mov|webm)$/i.test(entry.name)).map(entry => path.join(tempDir, entry.name));
      }
    }

    if (instagramMedia.length > 1) {
      setProgress('packaging', null, 'Packing Instagram album into a ZIP file…');
      const archivePath = path.join(tempDir, 'mr-downloader-instagram-album.zip');
      const zipScript = 'import os,sys,zipfile; z=zipfile.ZipFile(sys.argv[1], "w", zipfile.ZIP_DEFLATED); [z.write(p, os.path.basename(p)) for p in sys.argv[2:]]; z.close()';
      const zipped = await runProcess(python, ['-c', zipScript, archivePath, ...instagramMedia], 60000);
      if (zipped.code !== 0) throw new Error('Could not package Instagram media.');
      const info = await stat(archivePath);
      setProgress('ready', 100, 'Your Instagram album is ready. Sending it to your device…');
      res.status(200).set({ 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="mr-downloader-instagram-album.zip"', 'Content-Length': String(info.size), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      const cleanup = () => { if (tempDir) rm(tempDir, { recursive: true, force: true }).catch(() => {}); tempDir = null; };
      res.once('finish', cleanup); res.once('close', cleanup);
      createReadStream(archivePath).pipe(res);
      return;
    }

    if (instagramMedia.length === 1) {
      const onlyFile = instagramMedia[0];
      if (/\.(jpe?g|png|webp)$/i.test(onlyFile)) {
        const ext = path.extname(onlyFile).toLowerCase();
        const contentType = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
        const info = await stat(onlyFile);
        setProgress('ready', 100, 'Your Instagram photo is ready. Sending it to your device…');
        res.status(200).set({ 'Content-Type': contentType, 'Content-Disposition': 'attachment; filename="mr-downloader-instagram-photo' + ext + '"', 'Content-Length': String(info.size), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        const cleanup = () => { if (tempDir) rm(tempDir, { recursive: true, force: true }).catch(() => {}); tempDir = null; };
        res.once('finish', cleanup); res.once('close', cleanup);
        createReadStream(onlyFile).pipe(res);
        return;
      }
      sourceFile = { name: path.basename(onlyFile) };
    }

    if (!sourceFile) {
      download = await runProcess(ytdlp, [
        '--no-playlist', '--no-warnings', '--progress', '--newline', '--restrict-filenames',
        '--format', 'best[ext=mp4]/best',
        '--output', sourceTemplate,
        '--', url
      ], downloadTimeout, chunk => {
        const match = chunk.match(/\[download\]\s+([0-9]+(?:\.[0-9]+)?)%/);
        if (match) setProgress('downloading', Math.min(99, Number(match[1])), 'Downloading video… ' + Math.floor(Number(match[1])) + '%');
      });
      if (res.destroyed) { await cleanupTemp(); return; }
      if (download.timedOut) {
        setProgress('failed', null, 'The download took too long.');
        await cleanupTemp();
        return res.status(504).json({ error: 'The download took too long. Please try again.' });
      }
      if (download.code !== 0) {
        setProgress('failed', null, 'Could not download this link.');
        await cleanupTemp();
        const needsLogin = /private|login|sign in|authentication/i.test(download.stderr);
        const isInstagram = /instagram\.com/i.test(url);
        return res.status(422).json({ error: needsLogin ? 'This link may require login or may not be publicly accessible.' : isInstagram ? 'Could not access this public Instagram link. Stories and Highlights may require login; this version does not use private account data.' : 'Could not download this link. It may be unavailable or unsupported.' });
      }
      const files = await readdir(tempDir, { withFileTypes: true });
      sourceFile = files.find(entry => entry.isFile() && /^source\.(mp4|mkv|webm|mov|m4v|flv|3gp|ts|avi)$/i.test(entry.name));
    }
    if (!sourceFile) {
      await cleanupTemp();
      return res.status(422).json({ error: 'The source did not return a playable video.' });
    }

    // Deliver the downloaded media in its original container; do not transcode.
    const mediaPath = path.join(tempDir, sourceFile.name);
    const extension = path.extname(sourceFile.name).toLowerCase();
    const contentTypes = {
      '.mp4': 'video/mp4', '.m4v': 'video/x-m4v', '.mov': 'video/quicktime',
      '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo',
      '.flv': 'video/x-flv', '.3gp': 'video/3gpp', '.ts': 'video/mp2t'
    };
    const contentType = contentTypes[extension] || 'application/octet-stream';
    const info = await stat(mediaPath);
    if (!info.isFile() || info.size === 0) {
      await cleanupTemp();
      return res.status(422).json({ error: 'The source did not return a playable video.' });
    }

    setProgress('ready', 100, 'Your original video is ready. Sending it to your device…');
    res.status(200).set({
      'Content-Type': contentType,
      'Content-Disposition': 'attachment; filename="mr-downloader-video' + extension + '"',
      'Content-Length': String(info.size),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    });

    const cleanup = () => {
      if (tempDir) rm(tempDir, { recursive: true, force: true }).catch(() => {});
      tempDir = null;
    };
    res.once('finish', cleanup);
    res.once('close', cleanup);
    createReadStream(mediaPath).pipe(res);
  } catch (error) {
    setProgress('failed', null, 'The download could not be completed.');
    console.error('[MR Downloader] Request failed:', error.message);
    if (!res.headersSent && !res.destroyed) {
      res.status(503).json({ error: 'Download service could not complete the request. Please try again.' });
    } else if (!res.destroyed) {
      res.destroy(error);
    }
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
});

app.use((error, _req, res, _next) => {
  if (!res.headersSent) res.status(500).json({ error: 'Unexpected server error.' });
  else res.destroy(error);
});

app.listen(port, '0.0.0.0', () => console.log('MR Downloader listening on :' + port));
