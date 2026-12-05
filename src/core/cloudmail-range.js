import { open, statfs } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

function setting(name, fallback, min, max) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw Error(`Invalid ${name}`);
  }
  return value;
}

const THREADS = setting('CLOUDMAILRU_RANGE_THREADS', 32, 1, 64);
const CHUNK = setting('CLOUDMAILRU_RANGE_CHUNK_BYTES', 1048576, 65536, 4194304);
const RETRIES = setting('CLOUDMAILRU_RANGE_RETRIES', 5, 1, 10);
const TIMEOUT = setting('CLOUDMAILRU_RANGE_TIMEOUT_MS', 60000, 1000, 120000);
const MAX_BYTES = setting('CLOUDMAILRU_MAX_SOURCE_BYTES', 1073741824, 1, 1073741824);

function trusted(value) {
  const u = new URL(value);
  if (
    u.protocol !== 'https:' ||
    !/^cloclo\d+\.(?:cloud\.mail\.ru|datacloudmail\.ru)$/i.test(u.hostname) ||
    u.username || u.password || u.port || u.hash ||
    !u.pathname.startsWith('/public/')
  ) throw Error('Untrusted Cloud Mail.ru download URL');
  return u.href;
}

async function rangeFetch(url, range, signal) {
  let current = trusted(url);

  for (let i = 0; i < 4; i++) {
    const r = await fetch(current, {
      headers: {
        'Range': range,
        'Accept-Encoding': 'identity',
        'User-Agent': 'Mozilla/5.0'
      },
      redirect: 'manual',
      signal
    });

    if ([301, 302, 303, 307, 308].includes(r.status)) {
      const location = r.headers.get('location');
      await r.body?.cancel();
      if (!location) throw Error('Missing CDN redirect');
      current = trusted(new URL(location, current));
      continue;
    }

    return { response: r, url: current };
  }

  throw Error('Too many CDN redirects');
}

export async function resolveCloudOriginal(weblink, signal) {
  if (!/^[A-Za-z0-9_-]{2,64}\/[A-Za-z0-9_-]{2,128}$/.test(weblink)) {
    throw Error('Invalid Cloud Mail.ru weblink');
  }

  const r = await fetch('https://cloud.mail.ru/api/v2/dispatcher', {
    headers: {
      'User-Agent': 'Mozilla/5.0',
      'Referer': `https://cloud.mail.ru/public/${weblink}`,
      'Accept': 'application/json'
    },
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)])
  });

  if (!r.ok) {
    await r.body?.cancel();
    throw Error(`Dispatcher HTTP ${r.status}`);
  }

  const chunks = [];
  let length = 0;

  for await (const chunk of r.body) {
    length += chunk.length;
    if (length > 1048576) throw Error('Dispatcher response too large');
    chunks.push(chunk);
  }

  const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const base = data.body?.weblink_get?.[0]?.url;

  if (!base) throw Error('Download CDN not found');

  const source = trusted(`${base.replace(/\/+$/, '')}/${weblink}`);

  const probe = await rangeFetch(
    source,
    'bytes=0-0',
    AbortSignal.any([signal, AbortSignal.timeout(15000)])
  );

  const response = probe.response;
  const match = /^bytes 0-0\/(\d+)$/.exec(
    response.headers.get('content-range') || ''
  );

  await response.body?.cancel();

  const size = Number(match?.[1]);

  if (response.status !== 206 ||
      !Number.isSafeInteger(size) ||
      size < 1 || size > MAX_BYTES) {
    throw Error('Invalid original file size or Range support');
  }

  return {
    url: probe.url,
    size,
    etag: response.headers.get('etag')
  };
}

export async function downloadCloudOriginal(source, output, signal, verify = async () => {}) {
  const { url, size, etag } = source;

  const space = await statfs(dirname(output));
  const minFree = Number(process.env.DISK_CACHE_MIN_FREE_BYTES ?? 134217728);

  if (space.bavail * space.bsize < size * 2 + minFree) {
    throw Error('Insufficient disk space for original and M4A');
  }

  const controller = new AbortController();
  const combined = AbortSignal.any([signal, controller.signal]);
  const file = await open(output, 'wx', 0o600);

  let next = 0;
  let downloaded = 0;
  const count = Math.ceil(size / CHUNK);
  const started = Date.now();

  console.log(`[CloudMailRu] Range download: ${size} bytes, ${THREADS} workers`);

  const progress = setInterval(() => {
    const elapsed = Math.max(1, (Date.now() - started) / 1000);
    const speed = downloaded / elapsed / 1024;

    console.log(
      `[CloudMailRu] Range ${(downloaded / size * 100).toFixed(1)}% | ` +
      `${speed.toFixed(0)} KiB/s`
    );
  }, 5000);

  progress.unref();

  async function worker() {
    while (next < count) {
      combined.throwIfAborted();

      const index = next++;
      const start = index * CHUNK;
      const end = Math.min(size - 1, start + CHUNK - 1);
      const expected = end - start + 1;

      for (let attempt = 0; attempt < RETRIES; attempt++) {
        const deadline = new AbortController();
        const timer = setTimeout(() => deadline.abort(), TIMEOUT);

        try {
          const { response: r } = await rangeFetch(
            url,
            `bytes=${start}-${end}`,
            AbortSignal.any([combined, deadline.signal])
          );

          if (
            r.status !== 206 ||
            r.headers.get('content-range') !== `bytes ${start}-${end}/${size}` ||
            (etag && r.headers.get('etag') !== etag)
          ) {
            await r.body?.cancel();
            throw Error(`Invalid CDN range response: ${r.status}`);
          }

          const buffer = Buffer.allocUnsafe(expected);
          let received = 0;

          for await (const piece of r.body) {
            if (received + piece.length > expected) {
              throw Error('Oversized Range response');
            }

            buffer.set(piece, received);
            received += piece.length;
          }

          if (received !== expected) {
            throw Error('Incomplete Range response');
          }

          let written = 0;

          while (written < expected) {
            const result = await file.write(
              buffer, written, expected - written, start + written
            );

            if (!result.bytesWritten) throw Error('Disk write failed');
            written += result.bytesWritten;
          }

          downloaded += expected;
          await verify();
          break;

        } catch (error) {
          if (combined.aborted || attempt === RETRIES - 1) throw error;
          await sleep(250 * (attempt + 1), undefined, { signal: combined });
        } finally {
          clearTimeout(timer);
          deadline.abort();
        }
      }
    }
  }

  try {
    const workers = Array.from(
      { length: Math.min(THREADS, count) },
      async () => {
        try {
          await worker();
        } catch (error) {
          controller.abort(error);
          throw error;
        }
      }
    );

    const results = await Promise.allSettled(workers);
    const failure = results.find(r => r.status === 'rejected');

    if (failure) throw failure.reason;
    if (downloaded !== size) throw Error('Incomplete original file');

    await file.sync();

    console.log(
      `[CloudMailRu] Range completed in ${((Date.now() - started) / 1000).toFixed(1)}s`
    );
  } finally {
    controller.abort();
    clearInterval(progress);
    await file.close();
  }
}
