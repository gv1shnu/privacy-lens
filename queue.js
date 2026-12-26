import { randomUUID } from "node:crypto";

/**
 * A small first-come, first-served queue, kept in memory. A restart empties it.
 * Two people who ask for the same scan while it is pending share one visit.
 */
export function createQueue({ slots, maxWaiting = 30, keepMs = 30 * 60_000, abandonedMs = 90_000, maxKept = 200, now = Date.now }) {
  const jobs = new Map();
  const waiting = [];
  let active = 0;

  function tidy() {
    // A waiting scan that nobody has asked about for a while is not worth running.
    for (let i = waiting.length - 1; i >= 0; i--) {
      if (now() - waiting[i].seenAt > abandonedMs) jobs.delete(waiting.splice(i, 1)[0].id);
    }
    const finished = [...jobs.values()].filter((j) => j.finishedAt != null).sort((a, b) => a.finishedAt - b.finishedAt);
    finished.forEach((job, i) => {
      if (now() - job.finishedAt > keepMs || i < finished.length - maxKept) jobs.delete(job.id);
    });
  }

  function next() {
    tidy();
    while (active < slots && waiting.length) start(waiting.shift());
  }

  async function start(job) {
    active++;
    job.state = "scanning";
    try {
      job.result = await job.work();
      job.state = "done";
    } catch (err) {
      job.error = err.message;
      job.errorCode = err.code || null;
      job.state = "failed";
    } finally {
      job.finishedAt = now();
      active--;
      next();
    }
  }

  const view = ({ id, label, state, result, error, errorCode }, position) => ({
    id, label, state,
    ...(state === "waiting" && { ahead: position + active }),
    ...(state === "done" && { result }),
    ...(state === "failed" && { error, errorCode }),
  });

  return {
    /** Returns the job, or null when the queue is full. */
    add(key, label, work) {
      tidy();
      let job = [...jobs.values()].find((j) => j.key === key && j.finishedAt == null);
      if (!job) {
        if (active >= slots && waiting.length >= maxWaiting) return null;
        job = { id: randomUUID(), key, label, work, state: "waiting", seenAt: now(), finishedAt: null };
        jobs.set(job.id, job);
        waiting.push(job);
        next();
      }
      return this.get(job.id);
    },
    get(id) {
      const job = jobs.get(id);
      if (!job) return null;
      job.seenAt = now();
      tidy();
      return jobs.has(id) ? view(job, waiting.indexOf(job)) : null;
    },
    /** Runs work at once, or returns null when that would jump the queue. */
    runNow(work) {
      tidy();
      if (active >= slots || waiting.length) return null;
      active++;
      return Promise.resolve().then(work).finally(() => { active--; next(); });
    },
  };
}
