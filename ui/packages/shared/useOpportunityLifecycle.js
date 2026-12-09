import { computed, ref, unref } from 'vue';
import {
  ApiError,
  apiGet,
  apiPost,
  requestId,
} from './api.js';

export const LOST_REASON_OPTIONS = Object.freeze([
  { value: 'PRICE', label: '价格原因' },
  { value: 'COMPETITOR', label: '竞争对手' },
  { value: 'BUDGET', label: '预算未批准' },
  { value: 'DEMAND_GONE', label: '需求取消' },
  { value: 'SHELVED', label: '项目搁置' },
  { value: 'NO_CONTACT', label: '无法联系' },
  { value: 'OTHER', label: '其他' },
]);

export const RESTORE_STAGE_OPTIONS = Object.freeze([
  { value: 'QUALIFIED', label: '需求确认' },
  { value: 'PROPOSAL', label: '方案阶段' },
  { value: 'NEGOTIATION', label: '商务谈判' },
  { value: 'CONTACTED', label: '初步对接' },
]);

function unwrap(payload) {
  return payload?.data && typeof payload.data === 'object'
    ? payload.data
    : payload;
}

export function flattenChangeDraftBuckets(payload) {
  const source = unwrap(payload) || {};
  const buckets = Array.isArray(source)
    ? [source]
    : [
      source.items,
      source.toConfirm,
      source.mine,
      source.executed,
    ];
  const seen = new Set();
  const rows = [];
  for (const bucket of buckets) {
    if (!Array.isArray(bucket)) continue;
    for (const row of bucket) {
      const id = String(row?.id || row?.draftId || '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      rows.push(row);
    }
  }
  return rows;
}

export function changeDraftItems(row) {
  const candidates = [
    row?.items,
    row?.draft?.items,
    row?.changes,
    row?.draft?.changes,
  ];
  for (const candidate of candidates) {
    if (Array.isArray(candidate?.changes)) return candidate.changes;
    if (Array.isArray(candidate)) return candidate;
  }
  return [];
}

export function changeDraftActor(row) {
  return row?.initiatorName
    || row?.actorName
    || row?.createdByName
    || row?.draft?.initiatorName
    || row?.actor_userid
    || row?.initiatorUserid
    || row?.initiator_userid
    || '系统';
}

function historyKey(row, index) {
  return String(
    row?.id
    || row?.actionId
    || row?.action_id
    || [
      row?.fromStage || row?.from_stage || row?.from || '',
      row?.toStage || row?.to_stage || row?.to || '',
      row?.changedAt || row?.changed_at || row?.createdAt || row?.created_at || row?.at || '',
      row?.actorName || row?.actor_name || row?.actor_userid || row?.actorUserid || '',
    ].join(':')
    || index,
  );
}

export function mergeHistoryRows(...collections) {
  const seen = new Set();
  const rows = [];
  for (const collection of collections) {
    if (!Array.isArray(collection)) continue;
    for (const row of collection) {
      const key = historyKey(row, rows.length);
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push(row);
    }
  }
  return rows;
}

function normalizeDetailedDraft(summary, payload) {
  const detail = unwrap(payload) || {};
  const draft = detail.draft && typeof detail.draft === 'object'
    ? detail.draft
    : detail;
  return {
    ...summary,
    ...draft,
    items: Array.isArray(detail.items) ? detail.items : draft.items,
    hiddenFields: Array.isArray(detail.hiddenFields) ? detail.hiddenFields : [],
  };
}

function requestKey(kind, explicit = '') {
  return String(explicit || requestId(kind));
}

function retainKey(error) {
  if (error instanceof ApiError) {
    return error.status === 0 || error.status === 202 || error.status >= 500;
  }
  // fetch() 在网络断开时会直接抛出 TypeError，没有 ApiError 的 status=0。
  return error?.status === 0
    || (
      error?.name === 'TypeError'
      && /fetch|network|load failed|failed to fetch/i.test(String(error?.message || ''))
    );
}

export function useOpportunityLifecycle({
  opportunityId,
  currentUser,
} = {}) {
  const id = computed(() => String(unref(opportunityId) || '').trim());
  const userid = computed(() => String(unref(currentUser)?.userid || '').trim());
  const operationKeys = new Map();
  const auditLoading = ref(false);
  const auditError = ref('');
  const audit = ref({
    items: [],
    sourceStatus: {},
    dataTime: null,
    stageHistory: [],
    changeDrafts: [],
    handoffs: [],
    partial: false,
  });
  let auditSequence = 0;

  function stableKey(scope) {
    if (!operationKeys.has(scope)) operationKeys.set(scope, requestId(scope));
    return operationKeys.get(scope);
  }

  function rotate(scope) {
    operationKeys.delete(scope);
  }

  function settle(scope, error) {
    if (!retainKey(error)) rotate(scope);
  }

  function requireObject() {
    if (!id.value) throw new Error('缺少商机标识');
    return id.value;
  }

  async function markLost({
    reason,
    note = '',
    lostDate = '',
  } = {}) {
    if (!reason) throw new Error('请选择丢单原因');
    const scope = `opportunity-lost:${requireObject()}`;
    const key = stableKey(scope);
    try {
      const result = unwrap(await apiPost(
        `/api/opportunities/${encodeURIComponent(id.value)}/lost`,
        {
          reason: String(reason),
          note: String(note || '').trim() || null,
          lostDate: String(lostDate || '').trim() || null,
          requestId: key,
        },
      ));
      rotate(scope);
      return {
        ...result,
        requestId: result?.requestId || key,
      };
    } catch (error) {
      settle(scope, error);
      throw error;
    }
  }

  async function revive({
    restoreStage = 'QUALIFIED',
    note = '',
  } = {}) {
    const scope = `opportunity-revive:${requireObject()}`;
    const key = stableKey(scope);
    try {
      const result = unwrap(await apiPost(
        `/api/opportunities/${encodeURIComponent(id.value)}/revive`,
        {
          restoreStage,
          note: String(note || '').trim() || null,
          requestId: key,
        },
      ));
      rotate(scope);
      return {
        ...result,
        requestId: result?.requestId || key,
      };
    } catch (error) {
      settle(scope, error);
      throw error;
    }
  }

  async function previewHandoff({ toStage, candidateUserid = '' } = {}) {
    if (!toStage) throw new Error('请选择目标阶段');
    return unwrap(await apiPost('/api/stage-handoffs/preview', {
      objectType: 'opportunity',
      objectId: requireObject(),
      toStage,
      candidateUserid: String(candidateUserid || '').trim() || undefined,
    }));
  }

  async function createHandoff({
    toStage,
    toUserid = '',
    materials = '',
    result = '',
    nextStep = '',
    reason = '',
    sourceRevision = null,
    expectedAssignmentRevision = null,
  } = {}) {
    if (!toStage) throw new Error('请选择目标阶段');
    const scope = `opportunity-handoff:${requireObject()}`;
    try {
      const response = unwrap(await apiPost('/api/stage-handoffs', {
        objectType: 'opportunity',
        objectId: id.value,
        toStage,
        toUserid: String(toUserid || '').trim() || undefined,
        handoffPayload: {
          materials: String(materials || '')
            .split(/[\n,，]/)
            .map((item) => item.trim())
            .filter(Boolean),
          result: String(result || '').trim(),
          nextStep: String(nextStep || '').trim(),
          reason: String(reason || '').trim(),
        },
        sourceRevision,
        expectedAssignmentRevision,
        requestId: stableKey(scope),
      }));
      rotate(scope);
      return response;
    } catch (error) {
      settle(scope, error);
      throw error;
    }
  }

  async function preflightStage({
    toStage,
    expectedFromStage = '',
    proposedValues = null,
  } = {}) {
    if (!toStage) throw new Error('请选择目标阶段');
    return unwrap(await apiPost(
      `/api/opportunities/${encodeURIComponent(requireObject())}/stage-preflight`,
      {
        toStage,
        ...(expectedFromStage ? { expectedFromStage } : {}),
        ...(proposedValues && typeof proposedValues === 'object'
          ? { proposedValues }
          : {}),
      },
    ));
  }

  async function loadAudit({ draftLimit = 20 } = {}) {
    const objectId = requireObject();
    const sequence = ++auditSequence;
    auditLoading.value = true;
    auditError.value = '';
    try {
      const payload = unwrap(await apiGet(
        `/api/opportunities/${encodeURIComponent(objectId)}/history`
        + `?limit=${encodeURIComponent(Math.max(1, Math.min(500, Number(draftLimit) * 10 || 200)))}`,
      ));
      if (sequence !== auditSequence) return audit.value;
      const items = Array.isArray(payload?.items) ? payload.items : [];
      audit.value = {
        items,
        sourceStatus: payload?.sourceStatus && typeof payload.sourceStatus === 'object'
          ? payload.sourceStatus
          : {},
        dataTime: payload?.dataTime || payload?.asOf || null,
        stageHistory: items.filter((item) => item?.type === 'stage_changed'),
        changeDrafts: items.filter((item) => item?.type === 'field_change_draft'),
        handoffs: items.filter((item) => item?.type === 'stage_handoff'),
        lost: items.filter((item) => item?.type === 'sales_lost'),
        revive: items.filter((item) => item?.type === 'sales_revive'),
        partial: payload?.partial === true,
      };
      if (audit.value.partial) {
        const failedSources = Object.entries(audit.value.sourceStatus)
          .filter(([, state]) => state?.ok === false)
          .map(([source, state]) => `${source}${state?.error ? `（${state.error}）` : ''}`);
        auditError.value = failedSources.length
          ? `部分历史来源读取失败：${failedSources.join('；')}`
          : '部分历史来源读取失败，已展示其余记录。';
      }
      return audit.value;
    } catch (error) {
      if (sequence === auditSequence) {
        auditError.value = error?.message || '变更历史读取失败';
      }
      throw error;
    } finally {
      if (sequence === auditSequence) auditLoading.value = false;
    }
  }

  return {
    id,
    userid,
    audit,
    auditLoading,
    auditError,
    markLost,
    revive,
    preflightStage,
    previewHandoff,
    createHandoff,
    loadAudit,
  };
}
