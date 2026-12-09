import {
  appendDshRunEvent,
  listDshRunEvents,
} from './dshRunStore.js';
import {
  deleteArtifact,
  getArtifact,
} from '../collab/fileImportStore.js';
import {
  artifactMetadata,
  authorizeArtifactRead,
} from '../collab/artifactAccess.js';
import { issueArtifactDownloadToken } from '../collab/artifactDownloadToken.js';
import {
  companyExportObjectId,
  exportCompanies,
} from '../export/exportService.js';

export const DSH_COMPANY_EXPORT_TOOL = 'crm.companies.export';
export const DSH_ARTIFACT_GET_TOOL = 'artifacts.get';

export const DSH_COMPANY_EXPORT_DEFINITION = Object.freeze({
  name: DSH_COMPANY_EXPORT_TOOL,
  capabilityId: 'CAP-024',
  description: '按当前员工权限检索客户并生成可下载的 Excel 客户清单。仅当用户明确要求导出或下载客户清单时调用。',
  mode: 'READ',
  input_schema: {
    type: 'object',
    properties: {
      q: {
        type: 'string',
        description: '可选的公司名称或简称关键词；为空时导出当前员工可见的客户。',
        maxLength: 200,
      },
      limit: {
        type: 'number',
        description: '导出条数，最多 1000 条。',
        minimum: 1,
        maximum: 1000,
      },
    },
    additionalProperties: false,
  },
});

export const DSH_ARTIFACT_GET_DEFINITION = Object.freeze({
  name: DSH_ARTIFACT_GET_TOOL,
  capabilityId: 'CAP-024',
  description: '读取当前员工有权下载的制品元数据，并返回短时有效的签名下载凭证。',
  mode: 'READ',
  input_schema: {
    type: 'object',
    properties: {
      artifactId: {
        type: 'string',
        description: '制品 ID；必须来自当前员工的导出结果或文件中心。',
        pattern: '^art-[A-Za-z0-9_-]+$',
        maxLength: 200,
      },
    },
    required: ['artifactId'],
    additionalProperties: false,
  },
});

const ALLOWED_ARGUMENTS = new Set(['q', 'limit']);
const ALLOWED_ARTIFACT_ARGUMENTS = new Set(['artifactId']);

function parseArguments(value) {
  if (value == null) return { ok: true, args: {} };
  if (typeof value !== 'object' || Array.isArray(value)) return { ok: false };
  if (Object.keys(value).some((key) => !ALLOWED_ARGUMENTS.has(key))) return { ok: false };

  const args = {};
  if (value.q != null) {
    if (typeof value.q !== 'string') return { ok: false };
    const query = value.q.trim();
    if (query.length > 200) return { ok: false };
    if (query) args.q = query;
  }
  if (value.limit != null) {
    if (!Number.isInteger(value.limit) || value.limit < 1 || value.limit > 1000) {
      return { ok: false };
    }
    args.limit = value.limit;
  }
  return { ok: true, args };
}

function parseArtifactArguments(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false };
  if (Object.keys(value).some((key) => !ALLOWED_ARTIFACT_ARGUMENTS.has(key))) {
    return { ok: false };
  }
  const artifactId = typeof value.artifactId === 'string'
    ? value.artifactId.trim()
    : '';
  if (!/^art-[A-Za-z0-9_-]+$/.test(artifactId) || artifactId.length > 200) {
    return { ok: false };
  }
  return { ok: true, args: { artifactId } };
}

function cancelledResult() {
  return {
    status: 'cancelled',
    ok: false,
    code: 'TOOL_CANCELLED',
    message: '任务已取消。',
  };
}

function hasArtifactEvent(runId, artifactId) {
  return listDshRunEvents(runId, { limit: 1000 })
    .some((event) => (
      event.event_type === 'artifact.created'
      && String(event.payload?.artifactId || '') === String(artifactId || '')
    ));
}

async function recordArtifactEvent({
  claims,
  actor,
  artifact,
  expectedObjectId,
}) {
  if (!artifact?.artifactId) {
    return { ok: false, code: 'ARTIFACT_ID_MISSING' };
  }
  if (!/^art-[A-Za-z0-9_-]+$/.test(String(artifact.artifactId))) {
    return { ok: false, code: 'ARTIFACT_ID_INVALID' };
  }
  const stored = getArtifact(artifact.artifactId);
  if (
    !stored
    || String(stored.objectType || '') !== 'agent_run'
    || String(stored.objectId || '') !== String(expectedObjectId || '')
    || String(stored.ownerUserid || '') !== String(actor?.userid || '')
  ) {
    return { ok: false, code: 'ARTIFACT_OWNER_MISMATCH' };
  }
  if (hasArtifactEvent(claims.runId, artifact.artifactId)) {
    return { ok: true, replayed: true };
  }

  try {
    appendDshRunEvent({
      runId: claims.runId,
      leaseOwner: claims.leaseOwner,
      leaseEpoch: claims.leaseEpoch,
      eventType: 'artifact.created',
      payload: {
        artifactId: String(artifact.artifactId),
        filename: String(artifact.filename || '').slice(0, 160),
        mime: String(artifact.mime || '').slice(0, 160),
        size: Math.max(0, Number(artifact.size) || 0),
        createdAt: new Date().toISOString(),
      },
    });
  } catch (error) {
    return {
      ok: false,
      code: String(error?.code || 'ARTIFACT_EVENT_UNCONFIRMED'),
    };
  }
  return { ok: true, replayed: false };
}

export async function executeDshCompanyExport({
  claims,
  actor,
  arguments: rawArguments,
  signal,
  exportExecutor = exportCompanies,
} = {}) {
  if (signal?.aborted) return cancelledResult();
  const parsed = parseArguments(rawArguments);
  if (!parsed.ok) {
    return {
      status: 'failed',
      ok: false,
      code: 'TOOL_ARGUMENT_INVALID',
      message: '导出参数无效。',
    };
  }

  const runObjectId = companyExportObjectId({
    runId: claims.runId,
    ownerUserid: actor?.userid,
    q: parsed.args.q || '',
    limit: parsed.args.limit || 500,
  });
  let exported;
  try {
    exported = await exportExecutor(actor, {
      ...parsed.args,
      runId: claims.runId,
      signal,
    });
  } catch {
    return {
      status: 'unknown',
      ok: false,
      code: 'TOOL_RESULT_UNKNOWN',
      message: '文件可能已经生成，但结果尚未确认。请先到文件中心核对。',
    };
  }

  if (!exported) {
    return {
      status: 'failed',
      ok: false,
      code: 'EXPORT_FAILED',
      message: '客户清单生成失败。',
    };
  }
  if (exported.code === 'EXPORT_CANCELLED' || signal?.aborted) {
    return cancelledResult();
  }
  if (exported.ok === false) {
    const code = String(exported?.code || 'EXPORT_FAILED').toUpperCase();
    if (/FORBIDDEN|UNAUTHORIZED/.test(code)) {
      return { status: 'forbidden', ok: false, code };
    }
    return {
      status: 'failed',
      ok: false,
      code: /BAD_/.test(code) ? 'TOOL_ARGUMENT_INVALID' : 'TOOL_EXECUTION_FAILED',
      message: exported?.message || '客户清单生成失败。',
    };
  }
  if (exported.empty) {
    return {
      status: 'no_match',
      ok: false,
      code: 'TOOL_NO_MATCH',
      items: [],
      total: 0,
    };
  }

  const artifact = exported.artifact || {};
  if (signal?.aborted) {
    if (artifact.artifactId) deleteArtifact(artifact.artifactId);
    return cancelledResult();
  }
  const recorded = await recordArtifactEvent({
    claims,
    actor,
    artifact,
    expectedObjectId: runObjectId,
  });
  if (!recorded.ok) {
    if (['RUN_NOT_PROCESSING', 'LEASE_LOST'].includes(recorded.code)) {
      deleteArtifact(artifact.artifactId);
    }
    return {
      status: 'unknown',
      ok: false,
      code: 'ARTIFACT_EVENT_UNCONFIRMED',
      message: '文件已生成，但交付记录尚未确认。请先到文件中心核对。',
    };
  }

  return {
    status: 'ok',
    ok: true,
    code: 'ARTIFACT_CREATED',
    artifactId: String(artifact.artifactId),
    filename: String(artifact.filename || '').slice(0, 160),
    mime: String(artifact.mime || '').slice(0, 160),
    size: Math.max(0, Number(artifact.size) || 0),
    count: exported.count == null ? null : Number(exported.count),
    idempotent: exported.replayed === true,
  };
}

export async function executeDshArtifactGet({
  actor,
  arguments: rawArguments,
  signal,
  downloadSecret,
  credentialIssuer = issueArtifactDownloadToken,
  now = Date.now(),
} = {}) {
  if (signal?.aborted) return cancelledResult();
  const parsed = parseArtifactArguments(rawArguments);
  if (!parsed.ok) {
    return {
      status: 'failed',
      ok: false,
      code: 'TOOL_ARGUMENT_INVALID',
      message: '制品参数无效。',
    };
  }

  const access = authorizeArtifactRead(actor, parsed.args.artifactId);
  if (!access.ok) {
    return {
      status: 'forbidden',
      ok: false,
      code: 'TOOL_FORBIDDEN',
    };
  }
  if (signal?.aborted) return cancelledResult();

  let credential;
  try {
    credential = credentialIssuer({
      artifactId: access.artifact.id,
      actorUserId: actor.userid,
      secret: downloadSecret,
      now,
    });
  } catch {
    return {
      status: 'failed',
      ok: false,
      code: 'ARTIFACT_DOWNLOAD_UNAVAILABLE',
      message: '下载凭证暂不可用，请稍后重试。',
    };
  }

  const artifact = artifactMetadata(access.artifact);
  const endpoint = `/api/files/${encodeURIComponent(artifact.id)}/download`
    + `?token=${encodeURIComponent(credential.token)}`;
  return {
    status: 'ok',
    ok: true,
    objectType: 'artifact',
    artifact,
    download: {
      token: credential.token,
      expiresAt: credential.expiresAt,
      expiresInSeconds: credential.expiresInSeconds,
      endpoint,
    },
  };
}
