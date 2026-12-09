import crypto from 'node:crypto';
import {
  DSH_RUN_STATUS,
  appendDshRunEvent,
  getDshRun,
} from './dshRunStore.js';
import {
  BUDDY_PILOT_TOOL_MANIFEST,
  executeBuddyPilotTool,
  listBuddyPilotTools,
} from './toolGateway.js';
import { verifyToolTicket } from './toolTicket.js';

const MAX_BODY_BYTES = 1024 * 1024;
let mcpSdkPromise = null;
const WRITE_TOOL_NAMES = new Set(
  BUDDY_PILOT_TOOL_MANIFEST
    .filter((tool) => (
      String(tool.mode || '').toUpperCase() === 'WRITE'
      || tool.name === 'crm.companies.export'
    ))
    .map((tool) => tool.name),
);

function loadMcpSdk() {
  mcpSdkPromise ??= Promise.all([
    import('@modelcontextprotocol/sdk/server/index.js'),
    import('@modelcontextprotocol/sdk/server/streamableHttp.js'),
    import('@modelcontextprotocol/sdk/types.js'),
  ]).then(([server, transport, types]) => ({
    Server: server.Server,
    StreamableHTTPServerTransport: transport.StreamableHTTPServerTransport,
    CallToolRequestSchema: types.CallToolRequestSchema,
    ListToolsRequestSchema: types.ListToolsRequestSchema,
  })).catch((error) => {
    mcpSdkPromise = null;
    throw error;
  });
  return mcpSdkPromise;
}

function safeToken(value, maxLength = 160) {
  const text = String(value || '').trim();
  return /^[A-Za-z0-9_.:-]+$/.test(text)
    ? text.slice(0, maxLength)
    : null;
}

function safeOperations(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((operation) => {
      if (!operation || typeof operation !== 'object') return null;
      const summary = {
        type: safeToken(operation.type, 80),
        status: safeToken(operation.status, 80),
        errorCode: safeToken(operation.errorCode, 120),
      };
      if (!summary.type && !summary.status && !summary.errorCode) return null;
      return summary;
    })
    .filter(Boolean)
    .slice(0, 12);
}

function safeToolReceipt({ tool, write, envelope, fenceId = null }) {
  const operations = safeOperations(envelope?.operations);
  const status = String(safeToken(envelope?.status, 80) || 'unknown').toLowerCase();
  return {
    fenceId: safeToken(fenceId, 160),
    tool: safeToken(tool, 160) || 'unknown_tool',
    write: write === true,
    status,
    ok: envelope?.ok === true,
    code: safeToken(envelope?.code, 120),
    partialSuccess: envelope?.partialSuccess === true || status === 'partial',
    operations,
  };
}

function fenceLostResult({ phase, receipt = null }) {
  const partial = receipt?.partialSuccess === true || receipt?.status === 'partial';
  return toolResult({
    status: phase === 'before' ? 'cancelled' : (partial ? 'partial' : 'unknown'),
    ok: false,
    code: phase === 'before' ? 'RUN_LEASE_LOST' : 'TOOL_RECEIPT_FENCE_FAILED',
    message: phase === 'before'
      ? '运行租约已失效，未启动该工具。'
      : '工具结果未能通过运行 fencing，回执未写回模型，请核对业务记录。',
  });
}

function notifyFenceLost(onFenceLost) {
  try {
    onFenceLost?.();
  } catch {
    // The caller's abort hook is best-effort after fencing has already failed.
  }
}

async function runFencedToolCall({
  auth,
  request,
  signal,
  execute = executeBuddyPilotTool,
  onFenceLost = () => {},
}) {
  const binding = auth?.binding || {};
  const tool = safeToken(request?.params?.name, 160) || 'unknown_tool';
  const write = WRITE_TOOL_NAMES.has(tool);
  if (signal?.aborted) {
    notifyFenceLost(onFenceLost);
    return fenceLostResult({ phase: 'before' });
  }
  const fenceId = crypto.randomUUID();
  try {
    appendDshRunEvent({
      runId: binding.runId,
      leaseOwner: binding.leaseOwner,
      leaseEpoch: binding.leaseEpoch,
      eventType: 'tool.call.fenced',
      payload: {
        fenceId,
        phase: 'started',
        tool,
        write,
      },
    });
  } catch {
    notifyFenceLost(onFenceLost);
    return fenceLostResult({ phase: 'before' });
  }

  let envelope;
  try {
    envelope = await execute({
      ticket: auth?.ticket,
      tool: request?.params?.name,
      arguments: request?.params?.arguments || {},
      binding,
      signal,
    });
  } catch {
    envelope = {
      status: 'unknown',
      ok: false,
      code: 'TOOL_RESULT_UNKNOWN',
    };
  }

  const receipt = safeToolReceipt({
    tool,
    write,
    envelope,
    fenceId,
  });
  try {
    appendDshRunEvent({
      runId: binding.runId,
      leaseOwner: binding.leaseOwner,
      leaseEpoch: binding.leaseEpoch,
      eventType: 'tool.call.result',
      payload: receipt,
    });
  } catch {
    notifyFenceLost(onFenceLost);
    return fenceLostResult({ phase: 'after', receipt });
  }
  return toolResult(envelope);
}

function bearerToken(req) {
  const match = String(req.headers?.authorization || '').match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || '';
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let bytes = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        const error = new Error('MCP_REQUEST_TOO_LARGE');
        error.code = 'MCP_REQUEST_TOO_LARGE';
        reject(error);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch {
        const error = new Error('MCP_INVALID_JSON');
        error.code = 'MCP_INVALID_JSON';
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

function verifiedBindingForRequest(req) {
  const verified = verifyToolTicket(bearerToken(req));
  if (!verified.ok) return { ok: false, statusCode: 401 };

  const run = getDshRun(verified.claims.runId);
  if (!run || run.status !== DSH_RUN_STATUS.PROCESSING) {
    return { ok: false, statusCode: 403 };
  }
  const leaseUntil = Date.parse(String(run.lease_until || ''));
  if (
    String(run.tenant) !== String(verified.claims.tenantId)
    || String(run.actor_user_id) !== String(verified.claims.actorUserId)
    || String(run.scope_key) !== String(verified.claims.scopeKey)
    || String(run.lease_owner || '') !== String(verified.claims.leaseOwner)
    || Number(run.leaseEpoch) !== Number(verified.claims.leaseEpoch)
    || !Number.isFinite(leaseUntil)
    || leaseUntil <= Date.now()
  ) {
    return { ok: false, statusCode: 403 };
  }
  return {
    ok: true,
    ticket: bearerToken(req),
    binding: {
      tenantId: verified.claims.tenantId,
      runId: verified.claims.runId,
      scopeKey: verified.claims.scopeKey,
      leaseOwner: verified.claims.leaseOwner,
      leaseEpoch: verified.claims.leaseEpoch,
    },
  };
}

function mcpTool(definition) {
  return {
    name: definition.name,
    description: String(definition.description || '').slice(0, 2000),
    inputSchema: definition.input_schema,
    annotations: {
      readOnlyHint: definition.read_only !== false,
      destructiveHint: false,
      idempotentHint: definition.idempotent !== false,
      openWorldHint: false,
    },
  };
}

function toolResult(envelope) {
  const status = String(envelope?.status || 'unknown').trim().toLowerCase();
  return {
    content: [{
      type: 'text',
      text: JSON.stringify(envelope),
    }],
    structuredContent: envelope,
    isError: ['failed', 'unknown', 'partial', 'forbidden', 'cancelled'].includes(status),
  };
}

async function createServerForBinding(auth, signal, onFenceLost) {
  const {
    Server,
    CallToolRequestSchema,
    ListToolsRequestSchema,
  } = await loadMcpSdk();
  const server = new Server(
    { name: 'buddy-tools', version: '0.1.0' },
    {
      capabilities: { tools: {} },
      instructions: [
        '企业秘书工具可用于客户、历史项目、知识资料、正式会议决定、纪要线索、商机摘要和受控商机草稿。',
        '商机草稿的准备和修改不会建档。只有用户明确确认时才可提交草稿，UNKNOWN 或 PARTIAL 时必须提示人工核对。',
        '只有用户明确要求导出或下载客户清单时，才可调用客户清单导出工具。',
        '多个公司候选时先让用户选择，不得默认取第一条。',
        '只有 confirmedDecisions 中 status=CONFIRMED 的记录可称为正式决定；其余只能称为决定线索。',
        '不得根据模型输入伪造员工、租户、会话或运行身份。',
      ].join(' '),
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const manifest = await listBuddyPilotTools({
      ticket: auth.ticket,
      binding: auth.binding,
    });
    if (manifest.status !== 'ok') {
      throw new Error('TOOL_MANIFEST_FORBIDDEN');
    }
    return { tools: manifest.tools.map(mcpTool) };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    return runFencedToolCall({
      auth,
      request,
      signal,
      onFenceLost,
    });
  });

  return server;
}

export async function handleMcpPilotRequest(req, res) {
  const auth = verifiedBindingForRequest(req);
  if (!auth.ok) {
    res.writeHead(auth.statusCode, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(auth.statusCode === 401 ? 'Unauthorized' : 'Forbidden');
    return;
  }
  if (req.method !== 'POST') {
    res.writeHead(405, {
      Allow: 'POST',
      'Content-Type': 'text/plain; charset=utf-8',
    });
    res.end('Method Not Allowed');
    return;
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    res.writeHead(error.code === 'MCP_REQUEST_TOO_LARGE' ? 413 : 400, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end('Bad Request');
    return;
  }

  const abortController = new AbortController();
  const abort = () => {
    if (!res.writableEnded) abortController.abort();
  };
  req.once('aborted', abort);
  res.once('close', abort);
  const onFenceLost = () => {
    if (!abortController.signal.aborted) abortController.abort();
  };
  const { StreamableHTTPServerTransport } = await loadMcpSdk();
  const server = await createServerForBinding(auth, abortController.signal, onFenceLost);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch {
    if (!res.headersSent) {
      res.writeHead(500, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end('Internal Server Error');
    } else {
      res.end();
    }
  } finally {
    req.off('aborted', abort);
    res.off('close', abort);
    await server.close().catch(() => {});
  }
}

export const __mcpPilotServerInternals = Object.freeze({
  runFencedToolCall,
  safeToolReceipt,
  toolResult,
});
