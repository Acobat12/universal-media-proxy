import { runMediaJob } from '../core/media-scheduler.js';
import { resolveCloudOriginal, downloadCloudOriginal, createSharedCloudDownload } from '../core/cloudmail-range.js';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { pipeline } from 'node:stream/promises';
import { createReadStream } from 'node:fs';
import { mkdir, rename, stat, unlink, open, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fail } from '../core/errors.js';
import { createAdapterMediaStorage } from '../core/universal-media-storage.js';
import { signedProxyMediaUrlFromEnvelope } from '../core/vot-protobuf.js';

const MEDIA = /^\/media\/cloudmailru\/([A-Za-z0-9_-]{4,256})\/(audio\.m4a|video\.mp4)$/;
const registrations = new Map();
const jobs = new Map();
const TTL = 24 * 60 * 60 * 1000;
const LIMIT = 1000;
const cache = createAdapterMediaStorage('cloudmailru', id => jobs.has(id));
const CACHE_DIR = cache.directory;
cache.sweep().catch(e => console.error('[CloudMailRu] Initial cache sweep failed:', e));
const MAX_BUILD_MS = 20 * 60 * 1000;

function parseManifest(value) {
  let u;
  try { u = new URL(value); } catch { fail(400, 'Invalid Cloud Mail.ru manifest URL'); }
  if (u.protocol !== 'https:' || !/^cloclo[0-9]+\.cloud\.mail\.ru$/i.test(u.hostname) ||
      u.port || u.username || u.password || u.hash ||
      !/^\/(?:video\/(?:0p|[0-9]+p(?:_[0-9]+)?)|videowl\/view\/[A-Za-z0-9_-]+\/g\/[A-Za-z0-9_@.%+-]+\/(?:0p|[0-9]+p(?:_[0-9]+)?))\/[A-Za-z0-9_+=-]+\.m3u8$/i.test(u.pathname) ||
      [...u.searchParams.keys()].some(k => k !== 'double_encode') ||
      (u.searchParams.has('double_encode') && u.searchParams.get('double_encode') !== '1')) {
    fail(400, 'Untrusted Cloud Mail.ru manifest');
  }
  const encoded = /\/([^/]+)\.m3u8$/i.exec(u.pathname)[1];
  const id = encoded.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  if (!/^[A-Za-z0-9_-]{4,256}$/.test(id)) fail(400, 'Invalid Cloud Mail.ru video ID');
  return { id, manifestUrl: u.href };
}
function registered(id) {
  const item = registrations.get(id);
  if (!item || item.expires < Date.now()) {
    registrations.delete(id);
    fail(404, 'Cloud Mail.ru video not registered; reopen the player');
  }
  return item;
}
function filePath(id) { return join(CACHE_DIR, `${id}.m4a`); }
async function readyFile(id) {
  try {
    const s = await stat(filePath(id));
    return s.isFile() && s.size > 0 ? s : null;
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

const FETCH_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36',
  'Origin': 'https://cloud.mail.ru',
  'Referer': 'https://cloud.mail.ru/'
};
const PAGE_USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36';
const MAX_PUBLIC_HTML_BYTES = 2 * 1048576;

function parsePublicUrl(value) {
  let url;
  try { url = new URL(value); } catch { fail(400, 'Invalid Cloud Mail.ru public URL'); }
  if (url.protocol !== 'https:' || url.hostname !== 'cloud.mail.ru' || url.port ||
      url.username || url.password || url.search || url.hash) {
    fail(400, 'Untrusted Cloud Mail.ru public URL');
  }
  const match = /^\/public\/([A-Za-z0-9_-]{2,64})\/([A-Za-z0-9_-]{2,128})\/?$/.exec(url.pathname);
  if (!match) fail(400, 'Invalid Cloud Mail.ru public link');
  const weblink = `${match[1]}/${match[2]}`;
  return { publicUrl: `https://cloud.mail.ru/public/${weblink}`, weblink };
}

async function manifestFromPublicUrl(value) {
  const { publicUrl, weblink } = parsePublicUrl(value);
  const response = await fetch(publicUrl, {
    headers: {
      'User-Agent': PAGE_USER_AGENT,
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9'
    },
    redirect: 'error',
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) fail(502, `Cloud Mail.ru public page HTTP ${response.status}`);
  const declared = Number(response.headers.get('content-length'));
  if (declared > MAX_PUBLIC_HTML_BYTES) fail(502, 'Cloud Mail.ru public page too large');
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > MAX_PUBLIC_HTML_BYTES) fail(502, 'Cloud Mail.ru public page too large');
    chunks.push(chunk);
  }
  const html = Buffer.concat(chunks, size).toString('utf8');
  const match = html.match(/"videowl_view":\{"count":"[^"]+","url":"(https:\/\/cloclo\d+\.cloud\.mail\.ru\/videowl\/view\/[^"]+)"\}/);
  if (!match) fail(502, 'Cloud Mail.ru video token not found');
  const encoded = Buffer.from(weblink).toString('base64');
  const manifest = `${match[1]}/0p/${encoded}.m3u8?double_encode=1`;
  const parsed = parseManifest(manifest);
  // Validate the actual manifest before registration; the token may be stale.
  const master = await fetchLimited(parsed.manifestUrl, MAX_PLAYLIST_BYTES, AbortSignal.timeout(15000), {
    'User-Agent': PAGE_USER_AGENT,
    'Origin': 'https://cloud.mail.ru',
    'Referer': publicUrl,
    'Accept': '*/*'
  });
  if (!master.toString('utf8').startsWith('#EXTM3U')) fail(502, 'Cloud Mail.ru HLS unavailable');
  return parsed;
}

const SEGMENT_CONCURRENCY = 16;
const MAX_SEGMENTS = 2000;
const MAX_TOTAL_BYTES = 1024 * 1048576;
const MAX_PLAYLIST_BYTES = 2 * 1048576;
const MAX_SEGMENT_BYTES = 8 * 1048576;

function trustedCdnUrl(value, base, extension) {
  const u = new URL(value, base);
  if (u.protocol !== 'https:' || !/^cloclo[0-9]+\.cloud\.mail\.ru$/i.test(u.hostname) ||
      u.port || u.username || u.password || u.hash ||
      !u.pathname.endsWith(extension) ||
      [...u.searchParams.keys()].some(k => k !== 'double_encode') ||
      (u.searchParams.has('double_encode') && u.searchParams.get('double_encode') !== '1')) {
    throw new Error('Untrusted Cloud Mail.ru CDN URL');
  }
  return u.href;
}

async function fetchLimited(url, limit, signal, headers = FETCH_HEADERS) {
  const response = await fetch(url, {
    headers, redirect: 'error', signal
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Cloud Mail.ru HTTP ${response.status}`);
  }
  const declared = Number(response.headers.get('content-length'));
  if (declared > limit) {
    await response.body?.cancel().catch(() => {});
    throw new Error('Cloud Mail.ru response too large');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw new Error('Cloud Mail.ru response too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function playlistEntries(text) {
  return text.split(/\r?\n/).map(line => line.trim())
    .filter(line => line && !line.startsWith('#'));
}

async function buildRangeFile(id) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(Error('Range build timeout')), MAX_BUILD_MS);
  let reservation;
  let input;
  let partial;
  let child;

  try {
    const item = registered(id);
    if (!item.weblink) throw Error('Public weblink unavailable');

    const source = await resolveCloudOriginal(item.weblink, controller.signal);

    await mkdir(CACHE_DIR, { recursive: true });
    reservation = await cache.reserve(source.size * 2);

    partial = join(CACHE_DIR, `${id}.${process.pid}.${Date.now()}.partial.m4a`);
    input = `${partial}.hls-input`;

    reservation.watch(input);
    reservation.watch(partial);

    await downloadCloudOriginal(
      source, input, controller.signal,
      () => reservation.verify()
    );

    console.log('[CloudMailRu] Extracting audio from original');

    async function convert(codec) {
      controller.signal.throwIfAborted();

      await new Promise((resolve, reject) => {
        child = spawn('ffmpeg', [
          '-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
          '-i', input, '-map', '0:a:0', '-vn',
          '-c:a', codec,
          ...(codec === 'aac' ? ['-b:a', '128k'] : []),
          '-movflags', '+faststart', '-f', 'mp4', partial
        ], {
          stdio: ['ignore', 'ignore', 'pipe'],
          signal: controller.signal
        });

        reservation.track(child);

        let stderr = '';
        let spawnError;

        child.stderr.on('data', b => {
          stderr = (stderr + b.toString()).slice(-2048);
        });

        child.on('error', error => { spawnError = error; });

        child.on('close', code => {
          child = null;
          if (spawnError) reject(spawnError);
          else if (code === 0) resolve();
          else reject(Error(`FFmpeg exited ${code}: ${stderr}`));
        });
      });
    }

    try {
      await convert('copy');
    } catch (error) {
      controller.signal.throwIfAborted();
      console.warn('[CloudMailRu] Audio copy failed, trying AAC');
      await convert('aac');
    }

    const result = await stat(partial);

    if (!result.isFile() || !result.size) {
      throw Error('Invalid M4A output size');
    }

    await reservation.verify();
    await rename(partial, filePath(id));

    console.log(`[CloudMailRu] M4A ready: ${result.size} bytes`);

  } finally {
    clearTimeout(timer);
    controller.abort();
    if (child) child.kill('SIGKILL');
    if (input) await unlink(input).catch(() => {});
    if (partial) await unlink(partial).catch(() => {});
    reservation?.release();
  }
}

async function buildFile(id) {
  if (await readyFile(id)) return;
  if (jobs.has(id)) return jobs.get(id);
    const job = runMediaJob(async () => {
    if (await readyFile(id)) return;

    if (['range', 'redirect'].includes(process.env.CLOUDMAILRU_MODE) && registered(id).weblink) {
      try {
        await buildRangeFile(id);
        return;
      } catch (error) {
        console.warn('[CloudMailRu] Range failed; falling back to HLS:', error.message);
      }
    }

    const reservation = await cache.reserve(Math.min(Number(process.env.DISK_CACHE_MAX_BYTES || 1024 ** 3), 256 * 1024 ** 2));
    try {
    await mkdir(CACHE_DIR, { recursive: true });
    if (await readyFile(id)) return;
    const partial = join(CACHE_DIR, `${id}.${process.pid}.${Date.now()}.partial.m4a`);
    reservation.watch(partial);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Cloud Mail.ru build timeout')), MAX_BUILD_MS);
    let ffmpeg;
    let finished;
    try {
      const masterUrl = registered(id).manifestUrl;
      const masterText = (await fetchLimited(masterUrl, MAX_PLAYLIST_BYTES, controller.signal)).toString('utf8');
      if (!masterText.startsWith('#EXTM3U')) throw new Error('Invalid master HLS playlist');
      const variant = playlistEntries(masterText).find(line => /\/240p_[0-9]+\//.test(line));
      if (!variant) throw new Error('Cloud Mail.ru 240p variant not found');
      const variantUrl = trustedCdnUrl(variant, masterUrl, '.m3u8');
      const playlist = (await fetchLimited(variantUrl, MAX_PLAYLIST_BYTES, controller.signal)).toString('utf8');
      if (!playlist.startsWith('#EXTM3U') || !/^#EXT-X-ENDLIST\s*$/m.test(playlist)) {
        throw new Error('Incomplete HLS playlist');
      }
      if (/#EXT-X-(KEY|MAP|BYTERANGE|DISCONTINUITY)\b/.test(playlist)) {
        throw new Error('Unsupported HLS playlist features');
      }
      const segments = playlistEntries(playlist);
      const durations = [...playlist.matchAll(/^#EXTINF:/gm)];
      if (!segments.length || segments.length !== durations.length || segments.length > MAX_SEGMENTS) {
        throw new Error('Invalid HLS segment count');
      }
      const segmentUrls = segments.map(line => trustedCdnUrl(line, variantUrl, '.ts'));

      ffmpeg = spawn('ffmpeg', [
        '-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'mpegts', '-i', 'pipe:0',
        '-map', '0:a:0', '-vn', '-c:a', 'copy',
        '-movflags', '+faststart', '-f', 'mp4', partial
      ], { stdio: ['pipe', 'ignore', 'pipe'] });
      let stderr = '';
      ffmpeg.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-2000); });
      finished = new Promise((resolve, reject) => {
        ffmpeg.on('error', reject);
        ffmpeg.on('close', code => {
          if (code === 0) resolve();
          else reject(new Error(`ffmpeg exited ${code}: ${stderr}`));
        });
      });
      // Prevent an early ffmpeg failure from becoming an unhandled rejection.
      finished.catch(() => {});
      let totalBytes = 0;
      for (let i = 0; i < segmentUrls.length; i += SEGMENT_CONCURRENCY) {
        const batch = await Promise.all(segmentUrls.slice(i, i + SEGMENT_CONCURRENCY)
          .map(url => fetchLimited(url, MAX_SEGMENT_BYTES, controller.signal)));
        for (const data of batch) {
          totalBytes += data.length;
          if (totalBytes > MAX_TOTAL_BYTES) throw new Error('Cloud Mail.ru video exceeds 1024 MiB');
          if (ffmpeg.stdin.destroyed) throw new Error('ffmpeg input closed unexpectedly');
          if (!ffmpeg.stdin.write(data)) {
            await Promise.race([
              once(ffmpeg.stdin, 'drain'),
              finished.then(() => { throw new Error('ffmpeg exited before input completed'); }),
              new Promise((_, reject) => controller.signal.addEventListener('abort',
                () => reject(controller.signal.reason), { once: true }))
            ]);
          }
        }
      }
      ffmpeg.stdin.end();
      await finished;
      const result = await stat(partial);
      if (!result.size) throw new Error('Empty M4A');
      await reservation.verify();
      await rename(partial, filePath(id));
    } catch (error) {
      controller.abort(error);
      if (ffmpeg) {
        ffmpeg.stdin.destroy();
        ffmpeg.kill('SIGKILL');
        await finished?.catch(() => {});
      }
      await unlink(partial).catch(() => {});
      throw error;
    } finally {
      clearTimeout(timer);
    }
    } finally { reservation.release(); }
  });
  jobs.set(id, job);
  try { await job; } finally { jobs.delete(id); }
}

// Shared temporary disk cache; bounded lifetime and session count.
const shared = new Map();
const SHARED_LIMIT = 5;
const SHARED_IDLE = 3 * 60 * 1000;
async function acquireShared(id,item) {
  let entry=shared.get(id);
  if(entry?.closing) throw Error("Shared session closing; retry");
  if(entry && (entry.source.size!==item.source.size || entry.source.etag!==item.source.etag || entry.weblink!==item.weblink)) throw Error('Source changed while shared session active');
  if(!entry){
    if([...shared.values()].filter(e => !e.completed && !e.failed).length >= SHARED_LIMIT)
  throw Error('Shared download capacity reached');
    entry={source:item.source,weblink:item.weblink,users:0,controller:new AbortController()};
    shared.set(id,entry);
    const e=entry;
    e.ready=(async()=>{
      await mkdir(CACHE_DIR,{recursive:true});
      e.reservation=await cache.reserve(e.source.size);
      e.dir=await mkdtemp(join(CACHE_DIR,'.cloud-shared-'));
      const path=join(e.dir,'original.partial');
      e.reservation.watch(path);
      e.file=await open(path,'wx+',0o600);
      e.download=createSharedCloudDownload(e.source,e.weblink,e.file,e.controller.signal,()=>e.reservation.verify());
      console.log(`[CloudMailRu] Shared download started: ${id}`);
      e.download.done.then(() => {
  e.completed = true;
  console.log(`[CloudMailRu] Shared complete: ${id}`);
}, err => {
  e.failed = true;
  console.warn(`[CloudMailRu] Shared failed: ${id}: ${err.message}`);
});
    })();
  }
  clearTimeout(entry.timer);entry.users++;
  try{await entry.ready;if(entry.failed)throw Error('Shared download failed');return entry;}
  catch(err){releaseShared(id,entry,true);throw err;}
}
function releaseShared(id,e,immediate=false){
  if(--e.users>0)return;
  clearTimeout(e.timer);
  e.timer=setTimeout(async()=>{
    if(e.users)return;
    e.closing=true;e.controller.abort();
    try{await e.ready.catch(()=>{});await e.download?.done.catch(()=>{});await e.file?.close();if(e.dir)await rm(e.dir,{recursive:true,force:true});}
    catch(err){console.warn('[CloudMailRu] Shared cleanup:',err.message);}
    finally{e.reservation?.release();if(shared.get(id)===e)shared.delete(id);}
  },immediate||e.failed?0:SHARED_IDLE);e.timer.unref();
}
async function prewarm(id,item){
  let e;try{e=await acquireShared(id,item);const until=Date.now()+8000;
    while(Date.now()<until && !e.failed && e.download.prefix<Math.min(4194304,item.source.size))await new Promise(r=>setTimeout(r,100));
    console.log(`[CloudMailRu] Shared prefetch: ${id}, ${e.download.prefix} bytes`);
    return e.download.prefix>=Math.min(4194304,item.source.size);
  }catch(err){console.warn('[CloudMailRu] Shared prefetch:',err.message);return false;}finally{if(e)releaseShared(id,e);}
}

// Stream original bytes, never mix original and remuxed byte ranges.
async function streamOriginal(req, res, item, id) {
  const controller = new AbortController();
  const abort = () => { if (!res.writableFinished) controller.abort(new Error('Client disconnected')); };
  res.once('close', abort);
  const deadline = setTimeout(() => controller.abort(new Error('Stream timeout')), MAX_BUILD_MS);
  deadline.unref();
  let session, received = 0;
  try {
    if (!item.weblink) throw Error('Public weblink unavailable; register public URL again');
    const source = item.source;
    if (!source) throw Error('Original metadata unavailable; register again');
    const { size, etag } = source;
    const headers = {
      'Content-Type': 'video/mp4',
      'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    };
    const httpEtag = etag && (/^(?:W\/)?"[^"\r\n]*"$/.test(etag) ? etag : /^[A-Za-z0-9_-]+$/.test(etag) ? `"${etag}"` : undefined);
    if (httpEtag) headers.ETag = httpEtag;
    let start = 0, end = size - 1, status = 200;
    const range = req.method === 'HEAD' ? undefined : req.headers.range;
    const ifRange = req.headers['if-range'];
    if (range && (!ifRange || (etag && !etag.startsWith('W/') && ifRange === httpEtag))) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (m && (m[1] || m[2])) {
        if (!m[1]) {
          const suffix = Number(m[2]);
          start = Number.isSafeInteger(suffix) && suffix > 0 ? Math.max(0, size - suffix) : -1;
        } else {
          start = Number(m[1]);
          if (m[2]) end = Number(m[2]);
        }
      } else start = -1;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size || end < start) {
        res.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}`, 'Content-Length': 0 });
        res.end(); return;
      }
      end = Math.min(end, size - 1);
      status = 206;
    }
    const length = end - start + 1;
    headers['Content-Length'] = length;
    if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    if (req.method === 'HEAD') {
      console.log(`[CloudMailRu] Stream HEAD: ${id}, ${size} bytes`);
      res.writeHead(status, headers); res.end(); return;
    }
    console.log(`[CloudMailRu] Stream GET: ${id}, ${start}-${end}/${size}`);
    session = await acquireShared(id,item);
    console.log(`[CloudMailRu] Shared reader: ${id}, readers=${session.users}, cached=${session.download.downloaded}`);
    const blocks = session.download.read(start,end,controller.signal);
    try {
      const first = await blocks.next();
      if (first.done) throw Error('Empty CDN stream');
      res.writeHead(status, headers);
      await pipeline(async function* () {
        received += first.value.length;
        yield first.value;
        for await (const chunk of blocks) {
          received += chunk.length;
          yield chunk;
        }
        if (received !== length) throw Error('Incomplete CDN stream');
      }, res, { signal: controller.signal });
    } finally { await blocks.return(); }
    console.log(`[CloudMailRu] Stream complete: ${id}, ${received} bytes`);
  } catch (error) {
    console.warn(`[CloudMailRu] Stream failed: ${id}: ${error.message}; ${received} bytes yielded; abort=${controller.signal.reason?.message || "none"}`);
    if (!res.destroyed) {
      if (!res.headersSent) { res.writeHead(502, { 'Content-Type': 'text/plain' }); res.end('Cloud Mail.ru stream failed'); }
      else res.destroy(error);
    }
  } finally {
    clearTimeout(deadline);
    if (session) releaseShared(id,session);
    res.removeListener('close', abort);
    controller.abort();
  }
}

export const cloudmailru = {
  id: 'cloudmailru',
  mediaHosts: ['cloud.mail.ru'],
  mediaTranslationPriority: 10,
  matches(u) {
    try { parseManifest(u.href); return true; } catch { return false; }
  },
  stableMediaPath(u) {
    return `/media/cloudmailru/${parseManifest(u.href).id}/audio.m4a`;
  },
  async resolve(u) {
    const { id } = parseManifest(u.href);
    const item = registered(id);
    return {
      site: 'cloudmailru', id, contentType: 'application/vnd.apple.mpegurl',
      upstreams: [item.manifestUrl], headers: {}, metadata: { hls: true }
    };
  },
  async resolveMediaPath(path) {
    const m = MEDIA.exec(path);
    if (!m) fail(404, 'Invalid Cloud Mail.ru media path');
    const item = registered(m[1]);
    return this.resolve(new URL(item.manifestUrl));
  },
  async handleRequest({ req, res, url, base, send }) {
    if (url.pathname === '/api/cloudmailru/register' && req.method === 'POST') {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 2048) fail(413, 'Cloud Mail.ru registration too large');
        chunks.push(chunk);
      }
      let data;
      try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { fail(400, 'Invalid JSON'); }
      const { id, manifestUrl } = data?.publicUrl
        ? await manifestFromPublicUrl(data.publicUrl)
        : parseManifest(data?.manifestUrl);
      if (data?.videoId != null && data.videoId !== id) fail(400, 'Cloud Mail.ru video ID mismatch');
      for (const [key, expiry] of registrations) if (expiry.expires < Date.now()) registrations.delete(key);
      if (registrations.size >= LIMIT) registrations.delete(registrations.keys().next().value);
      const previous = registrations.get(id);
      if (!data?.publicUrl && previous && previous.manifestUrl !== manifestUrl) {
        // Preserve legacy registration behavior.
        await unlink(filePath(id)).catch(() => {});
      }
      // Public-link registration preserves cached audio across CDN token refreshes.
      registrations.set(id, {
        expires: Date.now() + TTL,
        manifestUrl,
        weblink: data?.publicUrl
          ? parsePublicUrl(data.publicUrl).weblink
          : previous?.weblink
      });
      const item = registered(id);
      const originalMode = process.env.CLOUDMAILRU_MODE === 'stream' && !!item.weblink;
      if (originalMode) {
        item.source = await resolveCloudOriginal(item.weblink, AbortSignal.timeout(35000));
        if (!item.source.isMp4) fail(415, 'Original is not an MP4 container');
      }
      const prefetchReady = process.env.CLOUDMAILRU_MODE === 'stream' && item.weblink && data?.prewarm === true
        ? await prewarm(id, item) : false;
      send(200, { mediaUrl: new URL(`/media/cloudmailru/${id}/${originalMode ? "video.mp4" : "audio.m4a"}`, base).href, prefetchReady });
      return true;
    }
    const match = MEDIA.exec(url.pathname);
    if (!match || !['GET', 'HEAD'].includes(req.method)) return false;
    const id = match[1];
    const item = registered(id);
    if (match[2] === 'video.mp4') {
      if (process.env.CLOUDMAILRU_MODE !== 'stream') fail(404, 'Original stream unavailable');
      await streamOriginal(req, res, item, id);
      return true;
    }
    if (process.env.CLOUDMAILRU_MODE === 'redirect' && item.weblink) {
      try {
        const source = await resolveCloudOriginal(item.weblink, AbortSignal.timeout(35000));
        console.log(`[CloudMailRu] Direct 307: ${id} -> ${new URL(source.url).hostname}`);
        res.writeHead(307, {
          Location: source.url,
          'Cache-Control': 'no-store',
          'Content-Length': '0'
        });
        res.end();
        return true;
      } catch (error) {
        console.warn('[CloudMailRu] Redirect resolution failed; falling back to Range/HLS:', error.message);
      }
    }
    cache.retain(id);
    try {
      await buildFile(id);
      const s = await readyFile(id);
      if (!s) throw new Error('M4A cache file missing');
      const common = { 'Content-Type': 'audio/mp4', 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=3600' };
      const range = req.headers.range;
      let start = 0, end = s.size - 1, status = 200;
      if (range) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(range);
        if (!m || (!m[1] && !m[2])) {
          res.writeHead(416, { ...common, 'Content-Range': `bytes */${s.size}` }); res.end(); cache.release(id); return true;
        }
        if (!m[1]) {
          const suffix = Number(m[2]);
          if (!Number.isSafeInteger(suffix) || suffix <= 0) {
            res.writeHead(416, { ...common, 'Content-Range': `bytes */${s.size}` }); res.end(); cache.release(id); return true;
          }
          start = Math.max(0, s.size - suffix);
        } else {
          start = Number(m[1]);
          if (m[2]) end = Number(m[2]);
        }
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= s.size || start > end) {
          res.writeHead(416, { ...common, 'Content-Range': `bytes */${s.size}` }); res.end(); cache.release(id); return true;
        }
        end = Math.min(end, s.size - 1);
        status = 206;
      }
      const headers = { ...common, 'Content-Length': end - start + 1 };
      if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${s.size}`;
      res.writeHead(status, headers);
      if (req.method === 'HEAD') { res.end(); cache.release(id); return true; }
      const stream = createReadStream(filePath(id), { start, end });
      stream.on('error', e => { console.error('[CloudMailRu] file read:', e); res.destroy(e); });
      let released = false;
      const release = () => { if (!released) { released = true; cache.release(id); } };
      res.on('close', () => { stream.destroy(); release(); });
      stream.on('close', release);
      stream.pipe(res);
    } catch (e) {
      cache.release(id);
      console.error('[CloudMailRu] M4A preparation failed:', e);
      if (!res.headersSent) { res.writeHead(502, { 'Content-Type': 'text/plain' }); res.end('Cloud Mail.ru M4A preparation failed'); }
      else res.destroy(e);
    }
    return true;
  },
  async prepareMediaTranslation(body, { publicBaseUrl }) {
    let signed;
    try { signed = signedProxyMediaUrlFromEnvelope(body); }
    catch { return null; }
    if (!signed) return null;
    let candidate, base;
    try { candidate = new URL(signed); base = new URL(publicBaseUrl); }
    catch { return null; }
    const match = MEDIA.exec(candidate.pathname);
    if (candidate.origin !== base.origin || !match || candidate.search || candidate.hash ||
        candidate.username || candidate.password) return null;
    registered(match[1]);
    return { body, mediaUrl: candidate.href };
  }
};
export default cloudmailru;
