import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { signedProxyMediaUrlFromEnvelope } from '../core/vot-protobuf.js';
import { fail } from '../core/errors.js';

const CDN = 'cdn.dbolical.com';
const MEDIA = /^\/media\/moddb\/([1-9][0-9]{0,15})\/video\.mp4$/;
// Persistent metadata belongs outside DISK_CACHE_DIR (which is automatically swept).
// The UMP installer already provisions /var/cache/universal-media-proxy for service state.
const store = resolvePath(process.env.MODDB_REGISTRY_DIR || '/var/cache/universal-media-proxy/moddb-registrations');
const registrations = new Map();
function save(id, item) {
  mkdirSync(store, { recursive: true });
  const path = resolvePath(store, `${id}.json`);
  writeFileSync(`${path}.tmp`, JSON.stringify(item), { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
  registrations.set(id, item);
}
function sourceUrl(value) {
  let u; try { u = new URL(value); } catch { fail(400, 'Invalid ModDB media URL'); }
  if (u.protocol !== 'https:' || u.hostname !== CDN || u.port || u.username || u.password || u.hash ||
      !/^\/cache\/videos\/[a-zA-Z0-9_./%~-]+\.mp4$/i.test(u.pathname) || /%2f|%5c|%2e/i.test(u.pathname) || u.pathname.includes('..')) fail(400, 'Untrusted ModDB media URL');
  return u.href;
}
function pageUrl(value) {
  let u; try { u = new URL(value); } catch { fail(400, 'Invalid ModDB page URL'); }
  if (u.protocol !== 'https:' || !['moddb.com','www.moddb.com'].includes(u.hostname) || u.port || u.username || u.password ||
      !(/^\/media\/iframe\/\d+\/?$/.test(u.pathname) || /\/videos\/[^/]+\/?$/.test(u.pathname))) fail(400, 'Invalid ModDB page URL');
  return u.origin + u.pathname.replace(/\/$/, '');
}
const pathFor = id => `/media/moddb/${id}/video.mp4`;
function registered(id) {
  if (!/^[1-9][0-9]{0,15}$/.test(id)) fail(400, 'Invalid ModDB ID');
  let item = registrations.get(id);
  if (!item) {
    try { item = JSON.parse(readFileSync(resolvePath(store, `${id}.json`), 'utf8')); }
    catch { fail(404, 'Registration missing: reopen video'); }
    item.source = sourceUrl(item.source);
    registrations.set(id, item);
  }
  return item;
}
function idFor(source) {
  // CDN paths do not contain a reliable video ID. Only use registered sources.
  for (const [id, item] of registrations) if (item.source === source) return id;
  fail(404, 'Register ModDB video first');
}
async function upstream(source, method, headers, signal) {
  let current = sourceUrl(source);
  for (let i = 0; i < 4; i++) {
    const response = await fetch(current, { method, headers, signal, redirect: 'manual' });
    if (![301,302,303,307,308].includes(response.status)) return response;
    const next = response.headers.get('location');
    await response.body?.cancel();
    if (!next) fail(502, 'CDN redirect without location');
    current = sourceUrl(new URL(next, current).href);
  }
  fail(502, 'Too many CDN redirects');
}
export const moddb = {
  id: 'moddb', mediaHosts: [CDN], mediaTranslationPriority: 10,
  matches(u) { try { sourceUrl(u.href); return true; } catch { return false; } },
  stableMediaPath(u) { return pathFor(idFor(sourceUrl(u.href))); },
  async resolve(u) {
    const source = sourceUrl(u.href), id = idFor(source);
    registered(id);
    return { site: 'moddb', id, contentType: 'video/mp4', upstreams: [source], headers: {}, metadata: { hls: false } };
  },
  async resolveMediaPath(path) {
    const m = MEDIA.exec(path); if (!m) fail(404, 'Invalid ModDB media path');
    return { site: 'moddb', id: m[1], contentType: 'video/mp4', upstreams: [registered(m[1]).source], headers: {}, metadata: { hls: false } };
  },
  async handleRequest({ req, res, url, base, send }) {
    if (url.pathname === '/api/moddb/register' && req.method === 'POST') {
      let bytes = 0; const chunks = [];
      for await (const chunk of req) { bytes += chunk.length; if (bytes > 8192) fail(413, 'Registration too large'); chunks.push(chunk); }
      let data; try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { fail(400, 'Invalid JSON'); }
      const page = pageUrl(data?.pageUrl);
      const id = String(data?.videoId ?? '');
      if (!/^[1-9][0-9]{0,15}$/.test(id)) fail(400, 'Invalid ModDB video ID');
      const iframe = /\/media\/iframe\/(\d+)$/.exec(page);
      if (iframe && iframe[1] !== id) fail(400, 'Video ID mismatch');
      const source = sourceUrl(data?.mediaUrl);
      save(id, { source, page });
      send(200, { mediaUrl: new URL(pathFor(id), base).href }); return true;
    }
    const m = MEDIA.exec(url.pathname);
    if (!m || !['GET','HEAD'].includes(req.method)) return false;
    const { source } = registered(m[1]);
    const controller = new AbortController();
    const abort = () => controller.abort();
    res.once('close', abort);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(300000)]);
    try {
      const headers = { 'accept-encoding': 'identity' };
      for (const key of ['range','if-range']) if (typeof req.headers[key] === 'string') headers[key] = req.headers[key];
      const response = await upstream(source, req.method, headers, signal);
      if (![200,206,416].includes(response.status)) { await response.body?.cancel(); fail(502, `ModDB CDN HTTP ${response.status}`); }
      if (response.status !== 416 && (!/^video\/mp4(?:;|$)/i.test(response.headers.get('content-type') || '') || !['','identity'].includes(response.headers.get('content-encoding') || ''))) { await response.body?.cancel(); fail(502, 'Unexpected CDN media response'); }
      const out = { 'Cache-Control': 'private, max-age=3600' };
      for (const key of ['content-type','content-length','content-range','accept-ranges','etag','last-modified']) { const value = response.headers.get(key); if (value !== null) out[key] = value; }
      console.info('[moddb] media request', { id: m[1], method: req.method, ip: req.socket.remoteAddress, range: headers.range, status: response.status });
      res.writeHead(response.status, out);
      if (req.method === 'HEAD' || !response.body) { await response.body?.cancel(); res.end(); }
      else await pipeline(Readable.fromWeb(response.body), res, { signal });
    } catch (e) {
      if (!res.headersSent && !res.destroyed) { res.writeHead(502, { 'Content-Type': 'text/plain' }); res.end('ModDB media proxy failed'); }
      else if (!res.destroyed) res.destroy(e);
      console.warn('[moddb] media request failed:', e.message);
    } finally { res.off('close', abort); }
    return true;
  },
  async prepareMediaTranslation(body, { publicBaseUrl }) {
    let candidate, base;
    try { const signed = signedProxyMediaUrlFromEnvelope(body); if (!signed) return null; candidate = new URL(signed); base = new URL(publicBaseUrl); } catch { return null; }
    const m = MEDIA.exec(candidate.pathname);
    if (!m || candidate.origin !== base.origin || candidate.search || candidate.hash || candidate.username || candidate.password) return null;
    registered(m[1]);
    return { body, mediaUrl: candidate.href };
  }
};
export default moddb;
