import http from 'node:http';
import https from 'node:https';

let proxyServer = null;
let proxyReady = false;
let currentTicket = '';
let upstreamUrl = null;

const FORWARDED_REQUEST_HEADERS = [
  'accept',
  'content-type',
  'mcp-protocol-version',
  'mcp-session-id',
];

const FORWARDED_RESPONSE_HEADERS = [
  'content-type',
  'cache-control',
  'mcp-session-id',
];

function copyHeaders(source, allowed) {
  const headers = {};
  for (const name of allowed) {
    if (source?.[name] != null) headers[name] = String(source[name]);
  }
  return headers;
}

export function dshMcpProxyHeaders(sourceHeaders, ticket) {
  return {
    ...copyHeaders(sourceHeaders, FORWARDED_REQUEST_HEADERS),
    authorization: `Bearer ${String(ticket || '')}`,
  };
}

export async function startDshMcpProxy({
  port = Number(process.env.DSH_MCP_PROXY_PORT || 8093),
  target = process.env.BUDDY_DSH_TOOL_URL || 'http://assistant-api:8090/mcp',
} = {}) {
  if (proxyReady && proxyServer?.listening) {
    return { ok: true, url: `http://127.0.0.1:${proxyServer.address().port}/mcp` };
  }

  let parsed;
  try {
    parsed = new URL(String(target || ''));
  } catch {
    return { ok: false, code: 'MCP_PROXY_TARGET_INVALID' };
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname) {
    return { ok: false, code: 'MCP_PROXY_TARGET_INVALID' };
  }
  upstreamUrl = parsed;

  proxyServer = http.createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/mcp') {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, code: 'NOT_FOUND' }));
      return;
    }
    if (!currentTicket) {
      res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, code: 'TOOL_TICKET_UNAVAILABLE' }));
      return;
    }

    const transport = upstreamUrl.protocol === 'https:' ? https : http;
    let clientGone = false;
    const abortUpstream = () => {
      if (!upstream.destroyed) upstream.destroy();
    };
    const onClientGone = () => {
      if (clientGone) return;
      clientGone = true;
      abortUpstream();
    };
    req.once('aborted', onClientGone);
    res.once('close', () => {
      if (!res.writableEnded) onClientGone();
    });
    const upstream = transport.request({
      protocol: upstreamUrl.protocol,
      hostname: upstreamUrl.hostname,
      port: upstreamUrl.port || undefined,
      method: 'POST',
      path: upstreamUrl.pathname || '/mcp',
      headers: dshMcpProxyHeaders(req.headers, currentTicket),
    }, (upstreamRes) => {
      if (clientGone) {
        upstreamRes.destroy();
        return;
      }
      res.writeHead(
        Number(upstreamRes.statusCode || 502),
        copyHeaders(upstreamRes.headers, FORWARDED_RESPONSE_HEADERS),
      );
      upstreamRes.once('aborted', () => {
        if (!res.writableEnded) res.destroy();
      });
      upstreamRes.once('error', () => {
        if (!res.writableEnded) res.destroy();
      });
      upstreamRes.pipe(res);
    });
    upstream.on('error', () => {
      if (clientGone || res.destroyed || res.writableEnded) return;
      const payload = JSON.stringify({ ok: false, code: 'MCP_PROXY_UPSTREAM_FAILED' });
      if (res.headersSent) {
        res.end();
        return;
      }
      res.writeHead(502, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(payload),
      });
      res.end(payload);
    });
    req.pipe(upstream);
  });

  const listenPort = Number.isInteger(Number(port)) && Number(port) >= 0
    ? Number(port)
    : 8093;
  await new Promise((resolve, reject) => {
    proxyServer.once('error', reject);
    proxyServer.listen(
      listenPort,
      '127.0.0.1',
      resolve,
    );
  }).catch(() => {
    proxyReady = false;
  });
  if (!proxyServer.listening) {
    return { ok: false, code: 'MCP_PROXY_LISTEN_FAILED' };
  }
  proxyReady = true;
  return {
    ok: true,
    url: `http://127.0.0.1:${proxyServer.address().port}/mcp`,
  };
}

export function setDshMcpProxyTicket(ticket) {
  currentTicket = String(ticket || '');
}

export function clearDshMcpProxyTicket() {
  currentTicket = '';
}

export function getDshMcpProxyState() {
  return {
    ready: Boolean(proxyReady && proxyServer?.listening),
    hasTicket: Boolean(currentTicket),
  };
}

export async function stopDshMcpProxy() {
  clearDshMcpProxyTicket();
  if (!proxyServer) return;
  const server = proxyServer;
  proxyServer = null;
  proxyReady = false;
  await new Promise((resolve) => server.close(() => resolve()));
}
