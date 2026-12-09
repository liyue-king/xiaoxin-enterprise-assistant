import http from 'node:http';
import {
  getDshWorkerHealth,
  runDshWorker,
} from '../src/core/agent/dshWorker.js';

const controller = new AbortController();
const port = Math.max(1, Number(process.env.DSH_WORKER_PORT || 8092));
const healthServer = http.createServer((req, res) => {
  if (req.method !== 'GET' || req.url !== '/healthz') {
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, code: 'NOT_FOUND' }));
    return;
  }
  const health = getDshWorkerHealth();
  res.writeHead(health.ok ? 200 : 503, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(health));
});

healthServer.listen(port, '127.0.0.1');
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    controller.abort();
    healthServer.close();
  });
}

runDshWorker({ signal: controller.signal }).catch((error) => {
  console.error(JSON.stringify({
    level: 'error',
    event: 'dsh.worker.exit',
    code: String(error?.code || 'DSH_WORKER_FAILED'),
    message: String(error?.message || 'unknown error').slice(0, 300),
  }));
  process.exitCode = 1;
});
