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

const THREADS = setting('CLOUDMAILRU_RANGE_THREADS', 32, 1, 128);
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

export async function rangeFetch(url, range, signal) {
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
    'bytes=0-31',
    AbortSignal.any([signal, AbortSignal.timeout(15000)])
  );

  const response = probe.response;
  const match = /^bytes 0-(\d+)\/(\d+)$/.exec(
    response.headers.get('content-range') || ''
  );

  const size = Number(match?.[2]);
  const expected = Math.min(32, size);
  let prefix = Buffer.alloc(0);
  if (response.status === 206 && match && Number(match[1]) === expected - 1 && expected > 0) {
    for await (const chunk of response.body) {
      if (prefix.length + chunk.length > expected) throw Error('Oversized CDN probe');
      prefix = Buffer.concat([prefix, chunk]);
    }
  } else await response.body?.cancel();

  if (response.status !== 206 ||
      !Number.isSafeInteger(size) ||
      size < 1 || size > MAX_BYTES || prefix.length !== expected) {
    throw Error('Invalid original file size or Range support');
  }

  return {
    url: probe.url,
    size,
    etag: response.headers.get('etag'),
    contentType: response.headers.get('content-type'),
    isMp4: prefix.length >= 12 && prefix.toString('ascii', 4, 8) === 'ftyp'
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

// Uniform ranges; stream every available contiguous byte, with bounded read-ahead.
const STREAM_BUFFER = setting('CLOUDMAILRU_STREAM_BUFFER_BYTES', 67108864, 4194304, 536870912);
const STREAM_THREADS = Math.min(THREADS, Math.floor(STREAM_BUFFER / CHUNK));
export async function* streamCloudOriginal(source, start, end, signal, weblink) {
  const controller = new AbortController();
  const combined = AbortSignal.any([signal, controller.signal]);
  let current = source, refresh;
  async function renew(stale) {
    if (current !== stale) return;
    if (!weblink || !source.etag || source.etag.startsWith('W/')) throw Error('Cannot safely refresh CDN without strong ETag');
    if (!refresh) refresh = (async () => {
      const fresh = await resolveCloudOriginal(weblink, combined);
      if (fresh.size !== source.size || fresh.etag !== source.etag) throw Error('CDN file identity changed');
      current = fresh;
      console.log('[CloudMailRu] CDN URL refreshed');
    })().finally(() => { refresh = undefined; });
    await refresh;
  }
  const pending = new Map(), active = new Set();
  const count = Math.ceil((end - start + 1) / CHUNK);
  const slots = Math.floor(STREAM_BUFFER / CHUNK);
  let next = 0, wake;
  const notify = () => { const fn = wake; wake = undefined; fn?.(); };
  combined.addEventListener('abort', notify, { once: true });
  async function block(state, first, last) {
    const expected = last - first + 1;
    for (let attempt = 0; attempt < RETRIES; attempt++) {
      combined.throwIfAborted();
      const deadline = new AbortController();
      let timer;
      const touch = () => { clearTimeout(timer); timer = setTimeout(() => deadline.abort(Error('CDN block idle timeout')), TIMEOUT); };
      touch();
      const selected = current;
      // Resume at the first missing byte only when identity is strongly verified.
      const offset = state.received;
      try {
        const { response: r } = await rangeFetch(selected.url, `bytes=${first + offset}-${last}`, AbortSignal.any([combined, deadline.signal]));
        if (r.status === 403) {
          await r.body?.cancel();
          await renew(selected);
          throw Error('CDN HTTP 403; refreshed URL');
        }
        const encoding = r.headers.get('content-encoding');
        const declared = r.headers.get('content-length');
        if (r.status !== 206 || !r.body || r.headers.get('content-range') !== `bytes ${first + offset}-${last}/${source.size}` ||
            (source.etag && r.headers.get('etag') !== source.etag) ||
            (encoding && encoding.toLowerCase() !== 'identity') ||
            (declared !== null && Number(declared) !== expected - offset)) {
          await r.body?.cancel();
          throw Error(`Invalid CDN block response: ${r.status}`);
        }
        for await (const piece of r.body) {
          touch();
          if (state.received + piece.length > expected) throw Error('Oversized CDN block');
          state.buffer.set(piece, state.received);
          state.received += piece.length;
          notify();
        }
        if (state.received !== expected) throw Error('Incomplete CDN block');
        return;
      } catch (error) {
        if (combined.aborted || attempt === RETRIES - 1 || state.received === expected ||
            (state.received && (!source.etag || source.etag.startsWith('W/')))) throw error;
        console.warn(`[CloudMailRu] Retry ${first + state.received}-${last}: ${error.message}`);
        await sleep(Math.min(5000, 250 * 2 ** attempt), undefined, { signal: combined });
      } finally { clearTimeout(timer); deadline.abort(); }
    }
  }
  function fill() {
    while (!combined.aborted && active.size < STREAM_THREADS && pending.size < slots && next < count) {
      const index = next++;
      const first = start + index * CHUNK;
      const last = Math.min(end, first + CHUNK - 1);
      const state = { buffer: Buffer.allocUnsafe(last - first + 1), received: 0, done: false };
      pending.set(index, state);
      const task = block(state, first, last).then(
        () => { state.done = true; }, error => { controller.abort(error); }
      ).finally(() => { active.delete(task); notify(); fill(); });
      active.add(task);
    }
  }
  try {
    console.log(`[CloudMailRu] Parallel stream: ${Math.min(STREAM_THREADS, count)} workers, ${CHUNK} byte blocks, progressive output`);
    fill();
    for (let index = 0; index < count; index++) {
      const state = pending.get(index);
      let sent = 0;
      while (true) {
        combined.throwIfAborted();
        if (sent < state.received) {
          const available = state.received;
          const piece = state.buffer.subarray(sent, available);
          sent = available;
          yield piece;
        } else if (state.done) break;
        else await new Promise(resolve => { wake = resolve; });
      }
      pending.delete(index);
      fill();
    }
  } finally {
    controller.abort();
    combined.removeEventListener('abort', notify);
    await Promise.allSettled([...active]);
  }
}
// One disk-backed download per source; readers never own CDN workers.
export function createSharedCloudDownload(source, weblink, file, signal, verify = async () => {}) {
  const controller = new AbortController();
  const combined = AbortSignal.any([signal, controller.signal]);
  const count = Math.ceil(source.size / CHUNK);
  const states = Array.from({length: count}, () => ({received:0, started:false}));
  const readers = new Map(), waiters = new Set();
  let current = source, refresh, failure, next = 0, downloaded = 0;
  function notify() { for (const fn of [...waiters]) fn(); }
  combined.addEventListener('abort', notify, {once:true});
  function wait(signal) { return new Promise((resolve,reject) => {
    const done = () => { waiters.delete(done); signal.removeEventListener('abort',done); signal.aborted ? reject(signal.reason) : resolve(); };
    waiters.add(done); signal.addEventListener('abort',done,{once:true}); if(signal.aborted) done();
  }); }
  async function renew(stale) {
    if(current !== stale) return;
    if(!source.etag || source.etag.startsWith('W/')) throw Error('Cannot refresh without strong ETag');
    if(!refresh) refresh = resolveCloudOriginal(weblink,combined).then(fresh => {
      if(fresh.size !== source.size || fresh.etag !== source.etag) throw Error('CDN file identity changed');
      current = fresh;
    }).finally(()=>{refresh=undefined;});
    await refresh;
  }
  function pick() {
    for(const pos of readers.values()) {
      const first = Math.floor(pos / CHUNK);
      for(let i=first;i<Math.min(count,first+4);i++) if(!states[i].started) {states[i].started=true;return i;}
    }
    while(next<count && states[next].started) next++;
    if(next<count) {states[next].started=true;return next++;}
  }
  async function block(index) {
    const state=states[index], first=index*CHUNK, last=Math.min(source.size-1,first+CHUNK-1), expected=last-first+1;
    for(let attempt=0;attempt<RETRIES;attempt++) {
      combined.throwIfAborted();
      const deadline=new AbortController(); let timer;
      const touch=()=>{clearTimeout(timer);timer=setTimeout(()=>deadline.abort(Error('CDN block idle timeout')),TIMEOUT);};
      const selected=current, offset=state.received; touch();
      try {
        const {response:r}=await rangeFetch(selected.url,`bytes=${first+offset}-${last}`,AbortSignal.any([combined,deadline.signal]));
        if(r.status===403){await r.body?.cancel();await renew(selected);throw Error('CDN URL refreshed');}
        const encoding=r.headers.get('content-encoding'), length=r.headers.get('content-length');
        if(r.status!==206 || !r.body || r.headers.get('content-range')!==`bytes ${first+offset}-${last}/${source.size}` || (source.etag && r.headers.get('etag')!==source.etag) || (encoding && encoding.toLowerCase()!=='identity') || (length!==null && Number(length)!==expected-offset)) {await r.body?.cancel();throw Error(`Invalid CDN range: ${r.status}`);}
        for await(const piece of r.body){
          touch(); if(state.received+piece.length>expected) throw Error('Oversized CDN block');
          let written=0; while(written<piece.length){const r=await file.write(piece,written,piece.length-written,first+state.received+written);if(!r.bytesWritten)throw Error('Disk write failed');written+=r.bytesWritten;}
          state.received+=written; downloaded+=written; notify();
        }
        if(state.received!==expected)throw Error('Incomplete CDN block');
        await verify();return;
      } catch(error){
        if(combined.aborted || attempt===RETRIES-1 || state.received===expected || (state.received && (!source.etag || source.etag.startsWith('W/'))))throw error;
        console.warn(`[CloudMailRu] Shared retry ${first+state.received}-${last}: ${error.message}`);
        await sleep(250*(attempt+1),undefined,{signal:combined});
      } finally{clearTimeout(timer);deadline.abort();}
    }
  }
  const done=Promise.allSettled(Array.from({length:Math.min(THREADS,count)},async()=>{
    try{while(!combined.aborted){const i=pick();if(i===undefined)return;await block(i);}}
    catch(e){failure??=e;controller.abort(e);}
  })).then(()=>{if(failure)throw failure;combined.throwIfAborted();if(downloaded!==source.size)throw Error('Incomplete shared download');});
  done.catch(()=>{});
  async function* read(start,end,signal){
    const token=Symbol(), readSignal=AbortSignal.any([signal,combined]);let pos=start;readers.set(token,pos);
    try{while(pos<=end){readSignal.throwIfAborted();const i=Math.floor(pos/CHUNK), offset=pos-i*CHUNK, available=states[i].received-offset;
      if(available<=0){await wait(readSignal);continue;}
      const n=Math.min(available,end-pos+1,65536), buf=Buffer.allocUnsafe(n);let got=0;
      while(got<n){const r=await file.read(buf,got,n-got,pos+got);if(!r.bytesRead)throw Error('Disk read failed');got+=r.bytesRead;}
      pos+=n;readers.set(token,pos);yield buf;
    }}finally{readers.delete(token);}
  }
  return {read,done,abort:()=>controller.abort(),get downloaded(){return downloaded;},get prefix(){let n=0;for(let i=0;i<count;i++){n+=states[i].received;if(states[i].received<Math.min(CHUNK,source.size-i*CHUNK))break;}return n;}};
}
