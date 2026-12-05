import { HttpError } from './errors.js';
export function createScheduler(limit, maxQueue, waitMs) {
  if (![limit,maxQueue,waitMs].every(n => Number.isSafeInteger(n) && n > 0)) throw Error('Invalid media scheduler configuration');
  let active = 0; const queue = [];
  function drain() {
    while (active < limit && queue.length) {
      const job = queue.shift(); clearTimeout(job.timer); active++;
      Promise.resolve().then(job.fn).then(job.resolve, job.reject).finally(() => { active--; drain(); });
    }
  }
  return { run(fn) {
    if (queue.length >= maxQueue) return Promise.reject(new HttpError(503, 'Media queue full; retry later'));
    return new Promise((resolve,reject) => {
      const job = {fn,resolve,reject};
      job.timer = setTimeout(() => { const i = queue.indexOf(job); if (i >= 0) { queue.splice(i,1); reject(new HttpError(503,'Media queue wait exceeded; retry later')); } }, waitMs);
      queue.push(job); drain();
    });
  }, stats() { return {active, queued:queue.length, limit}; } };
}
const scheduler = createScheduler(Number(process.env.MEDIA_CACHE_CONCURRENT || 10), Number(process.env.MEDIA_QUEUE_MAX || 100), Number(process.env.MEDIA_QUEUE_WAIT_MS || 120000));
export const runMediaJob = fn => scheduler.run(fn);
export const mediaJobStats = () => scheduler.stats();
