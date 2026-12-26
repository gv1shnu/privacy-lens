// Stops a scan before the server runs out of memory. A heavy page can need more
// than a small host has, and then the host kills the whole server, not the scan.
import { readdirSync, readFileSync } from "node:fs";

const MB = 1024 * 1024;
const read = (path) => { try { return readFileSync(path, "utf8"); } catch { return ""; } };

/** The most memory in MB that the server and its browsers may use together. */
export function memoryLimit(env = process.env, cgroup = read("/sys/fs/cgroup/memory.max") || read("/sys/fs/cgroup/memory/memory.limit_in_bytes")) {
  if (Number(env.SCAN_MEMORY_LIMIT_MB) > 0) return Number(env.SCAN_MEMORY_LIMIT_MB);
  const host = Number(cgroup) / MB; // "max" and a huge number both mean no limit
  if (host > 0 && host < 65536) return Math.round(host * 0.82);
  return env.RENDER ? 420 : Infinity; // the smallest Render plan has 512 MB
}

/** Process ids of `root` and everything it started, with their private memory in MB. */
export function processTree(root = process.pid) {
  const all = new Map();
  let ids = [];
  try { ids = readdirSync("/proc").filter((p) => /^\d+$/.test(p)); } catch { /* not Linux */ }
  for (const id of ids) {
    const status = read(`/proc/${id}/status`);
    const field = (name) => Number(status.match(new RegExp(`^${name}:\\s*(\\d+)`, "m"))?.[1] ?? 0);
    if (status) all.set(Number(id), { parent: field("PPid"), mb: field("RssAnon") / 1024 });
  }
  const tree = new Set([root]);
  for (let size = 0; size !== tree.size;) {
    size = tree.size;
    for (const [id, p] of all) if (tree.has(p.parent)) tree.add(id);
  }
  return { ids: [...tree], mb: [...tree].reduce((sum, id) => sum + (all.get(id)?.mb ?? 0), 0) };
}

/** Ends the browser when the limit is passed. `exceeded` then explains the failure. */
export function watchMemory(browserPid, limit = memoryLimit()) {
  const watch = { exceeded: false, stop: () => clearInterval(timer) };
  const timer = Number.isFinite(limit) && browserPid ? setInterval(() => {
    if (processTree().mb <= limit) return;
    watch.exceeded = true;
    watch.stop();
    for (const id of processTree(browserPid).ids) try { process.kill(id, "SIGKILL"); } catch { /* already gone */ }
  }, 200) : undefined;
  return watch;
}
