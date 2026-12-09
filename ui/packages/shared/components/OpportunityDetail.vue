<script setup>
import { computed, nextTick, reactive, ref, watch } from 'vue';
import AppIcon from './AppIcon.vue';
import EntityDrawer from './EntityDrawer.vue';
import OpportunityQuotationPanel from './OpportunityQuotationPanel.vue';
import StateBlock from './StateBlock.vue';
import StatusPill from './StatusPill.vue';
import {
  FIELD_GROUPS,
  fieldMeta,
  optionLabel,
} from '../fields.js';
import {
  dateOnly,
  dateTime,
  isOverdue,
  moneyFen,
  moneyFenWan,
  moneyWan,
  moneyYuan,
  STAGE_ORDER,
  stageLabel,
} from '../format.js';
import {
  LOST_REASON_OPTIONS,
  RESTORE_STAGE_OPTIONS,
  useOpportunityLifecycle,
} from '../useOpportunityLifecycle.js';

const props = defineProps({
  open: { type: Boolean, default: false },
  detail: { type: Object, default: null },
  fields: { type: Object, default: null },
  catalog: { type: Array, default: () => [] },
  followups: { type: Array, default: () => [] },
  contacts: { type: Array, default: () => [] },
  people: { type: Array, default: () => [] },
  staff: { type: Array, default: () => [] },
  currentUser: { type: Object, default: null },
  canManage: { type: Boolean, default: true },
  extras: { type: Object, default: () => ({}) },
  contracts: { type: Array, default: () => [] },
  mobile: { type: Boolean, default: false },
  saveAction: { type: Function, default: null },
  confirmSaveAction: { type: Function, default: null },
  followupAction: { type: Function, default: null },
  stageAction: { type: Function, default: null },
});

const emit = defineEmits(['close', 'refresh', 'changed', 'open-customer']);

const activeTab = ref('fields');
const activeGroup = ref('basic');
const editing = ref(false);
const saving = ref(false);
const confirmingSave = ref(false);
const pendingProposal = ref(null);
const followupText = ref('');
const followupSaving = ref(false);
const actionError = ref('');
const stageTarget = ref('');
const stageOpen = ref(false);
const stagePanel = ref(null);
const stagePreflight = ref(null);
const stagePreflighting = ref(false);
const stageExecuting = ref(false);
const moreOpen = ref(false);
const morePanel = ref(null);
const lostOpen = ref(false);
const lostReason = ref('');
const lostNote = ref('');
const lostDate = ref('');
const reviveOpen = ref(false);
const reviveStage = ref('QUALIFIED');
const reviveNote = ref('');
const handoffOpen = ref(false);
const handoffTarget = ref('');
const handoffCandidate = ref('');
const handoffPreview = ref(null);
const handoffMaterials = ref('');
const handoffResult = ref('');
const handoffNextStep = ref('');
const handoffReason = ref('');
const lifecycleBusy = ref(false);
const lifecycleNotice = ref('');
const draft = reactive({});

const values = computed(() => props.fields?.values || {});
const editableKeys = computed(() => new Set(props.fields?.editable || []));
const stage = computed(() => String(props.detail?.stage || props.fields?.stage || 'LEAD').toUpperCase());
const groupDefinitions = computed(() => FIELD_GROUPS.map((group) => ({
  ...group,
  fields: group.fields
    .map((key) => fieldMeta(props.catalog, key))
    .filter((field) => field.readable !== false),
})));
const currentGroup = computed(() => (
  groupDefinitions.value.find((group) => group.key === activeGroup.value)
  || groupDefinitions.value[0]
));
const readableCount = computed(() => Object.keys(values.value).length);
const filledCount = computed(() => Object.values(values.value)
  .filter((value) => value != null && value !== '' && (!Array.isArray(value) || value.length)).length);
const editableCount = computed(() => props.fields?.editable?.length || 0);
const stageIndex = computed(() => Math.max(0, STAGE_ORDER.indexOf(stage.value)));
const nextStages = computed(() => STAGE_ORDER
  .filter((item, index) => index > stageIndex.value && !['LOST', 'CLOSED'].includes(item)));
const handoffStageOptions = computed(() => [...new Set([
  stage.value,
  ...nextStages.value,
])].filter((item) => !['LEAD', 'LOST', 'CLOSED'].includes(item)));
const isLost = computed(() => stage.value === 'LOST');
const isClosed = computed(() => stage.value === 'CLOSED');
const canRunHandoff = computed(() => Boolean(
  props.canManage && props.detail?.id && !isLost.value && !isClosed.value,
));
const handoffCandidates = computed(() => (
  Array.isArray(handoffPreview.value?.candidates)
    ? handoffPreview.value.candidates
    : []
));
const lifecycle = useOpportunityLifecycle({
  opportunityId: computed(() => props.detail?.id || ''),
  currentUser: computed(() => props.currentUser),
});
const historyRows = computed(() => lifecycle.audit.value.items || []);
const historySources = Object.freeze([
  { key: 'crm_stage_history', label: '阶段变化' },
  { key: 'sales_lost_events', label: '丢单记录' },
  { key: 'sales_revive_events', label: '恢复记录' },
  { key: 'change_drafts', label: '字段确认' },
  { key: 'stage_handoffs', label: '阶段交接' },
]);
const historySourceRows = computed(() => {
  const sourceStatus = lifecycle.audit.value.sourceStatus || {};
  const known = new Set(historySources.map((item) => item.key));
  return [
    ...historySources.map((source) => ({
      ...source,
      ...(sourceStatus[source.key] || {}),
    })),
    ...Object.entries(sourceStatus)
      .filter(([source]) => !known.has(source))
      .map(([source, state]) => ({
        key: source,
        label: source,
        ...(state || {}),
      })),
  ];
});
const linkedContracts = computed(() => props.contracts.filter((contract) => (
  String(contract.customer || '') === String(props.detail?.company || '')
)));
const latestFollowups = computed(() => [...props.followups].slice(0, 12));
const contactRows = computed(() => props.contacts.map((contact) => {
  const person = props.people.find((item) => String(item.id) === String(contact.personId));
  const name = [person?.name?.firstName, person?.name?.lastName]
    .filter(Boolean)
    .join('') || person?.name || contact.personId;
  return {
    ...contact,
    name,
    title: person?.jobTitle || '',
    primary: contact.isPrimary === true,
  };
}));

const groupTabLabels = {
  fields: '业务字段',
  followups: '跟进',
  solution: '技术方案',
  quotations: '报价单',
  handoff: '人员交接',
  contracts: '合同',
  history: '操作记录',
};

function resetDraft() {
  for (const key of Object.keys(draft)) delete draft[key];
  for (const [key, value] of Object.entries(values.value)) {
    draft[key] = Array.isArray(value) ? [...value] : value;
    if (key === 'amount' && value != null) draft[key] = Number(value);
  }
  editing.value = false;
  actionError.value = '';
  activeTab.value = 'fields';
  activeGroup.value = 'basic';
  followupText.value = '';
  stageTarget.value = '';
  stageOpen.value = false;
  stagePreflight.value = null;
  stagePreflighting.value = false;
  stageExecuting.value = false;
  moreOpen.value = false;
  lostOpen.value = false;
  lostReason.value = '';
  lostNote.value = '';
  lostDate.value = '';
  reviveOpen.value = false;
  reviveStage.value = 'QUALIFIED';
  reviveNote.value = '';
  handoffOpen.value = false;
  handoffTarget.value = '';
  handoffCandidate.value = '';
  handoffPreview.value = null;
  handoffMaterials.value = '';
  handoffResult.value = '';
  handoffNextStep.value = '';
  handoffReason.value = '';
  lifecycleBusy.value = false;
  lifecycleNotice.value = '';
  pendingProposal.value = null;
}

watch(
  () => [props.open, props.detail?.id, props.fields?.values],
  () => {
    if (props.open) resetDraft();
  },
  { deep: true },
);

function inputValue(field) {
  const value = draft[field.key];
  if (field.key === 'amount' && value != null && value !== '') {
    return (Number(value) / 1_000_000).toFixed(2);
  }
  if (field.type === 'datetime' && value) return String(value).slice(0, 16);
  if (field.type === 'date' && value) return String(value).slice(0, 10);
  if (field.type === 'multiselect') return Array.isArray(value) ? value.join(',') : value || '';
  return value ?? '';
}

function updateDraft(field, event) {
  const raw = event?.target?.value ?? '';
  if (field.type === 'multiselect') {
    draft[field.key] = String(raw).split(/[,，、]/).map((item) => item.trim()).filter(Boolean);
    return;
  }
  if (field.key === 'amount') {
    draft[field.key] = raw === '' ? null : Math.round(Number(raw) * 1_000_000);
    return;
  }
  if (field.type === 'number' || field.type === 'amount') {
    draft[field.key] = raw === '' ? null : Number(raw);
    return;
  }
  draft[field.key] = raw;
}

function equalFieldValue(left, right) {
  if (Array.isArray(left) || Array.isArray(right)) {
    return JSON.stringify(left || []) === JSON.stringify(right || []);
  }
  return String(left ?? '') === String(right ?? '');
}

function displayValue(field) {
  const key = field.key;
  const value = values.value[key];
  if (key === 'customerId' && props.detail?.company) return props.detail.company;
  if (key === 'sourceCode' && String(value || '').toUpperCase() === 'WEB') return '网页录入';
  if (key === 'stage') return stageLabel(stage.value);
  if (key === 'amount') {
    return props.detail?.amountHidden || props.fields?.amountHidden
      ? '金额不可见'
      : moneyFenWan(value);
  }
  if (key === 'budgetAmount') return value == null ? '未填写' : moneyYuan(value);
  if (key === 'maintenanceOwnerUserid') return props.detail?.maintenanceOwnerName || value || '待分配';
  if (key === 'decisionOwnerUserid') return props.detail?.decisionOwnerName || value || '未设置';
  if (key === 'nextActionOwnerUserid') return props.detail?.nextActionOwnerName || personName(value) || '待分配';
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(value || ''))) {
    if (key === 'entityId') return '已关联签约主体';
    if (key === 'customerId') return props.detail?.company || '已关联客户';
    if (key === 'contactId') return '已关联联系人';
    return '系统内部编号';
  }
  if (field.optionSource === 'user' && field.options?.length) return optionLabel(field, value);
  if (field.options?.length) return optionLabel(field, value);
  if (field.type === 'date') return dateOnly(value);
  if (field.type === 'datetime') return dateTime(value);
  if (field.type === 'multiselect') {
    return Array.isArray(value) && value.length
      ? value.map((item) => optionLabel(field, item)).join('、')
      : '未填写';
  }
  if (field.type === 'number' && key === 'winRate') return value == null ? '未设置' : `${value}%`;
  return value == null || value === '' ? '未填写' : String(value);
}

function fieldEditable(field) {
  return editableKeys.value.has(field.key);
}

function saveChanges() {
  actionError.value = '';
  const changes = [];
  for (const key of props.fields?.editable || []) {
    const oldValue = values.value[key];
    const newValue = draft[key];
    if (!equalFieldValue(oldValue, newValue)) {
      changes.push({ key, oldValue, newValue });
    }
  }
  if (changes.length === 0) {
    actionError.value = '没有修改可保存字段。';
    return;
  }
  saving.value = true;
  Promise.resolve(props.saveAction ? props.saveAction(changes) : null)
    .then((proposal) => {
      if (!proposal?.draftId) throw new Error('服务端未返回可核对的变更提案');
      pendingProposal.value = {
        ...proposal,
        requestId: proposal.requestId || `opportunity-field-${proposal.draftId}`,
        changes,
      };
    })
    .catch((error) => {
      actionError.value = error?.message || '字段保存失败';
    })
    .finally(() => {
      saving.value = false;
    });
}

function setOwnerDraft(key, value) {
  draft[key] = value || '';
}

function confirmChanges() {
  if (!pendingProposal.value) return;
  confirmingSave.value = true;
  actionError.value = '';
  Promise.resolve(
    props.confirmSaveAction
      ? props.confirmSaveAction(pendingProposal.value)
      : null,
  )
    .then(() => {
      pendingProposal.value = null;
      editing.value = false;
    })
    .catch((error) => {
      actionError.value = error?.message || '变更确认失败';
    })
    .finally(() => {
      confirmingSave.value = false;
    });
}

function sendFollowup() {
  const text = followupText.value.trim();
  if (!text) {
    actionError.value = '请填写跟进内容。';
    return;
  }
  followupSaving.value = true;
  actionError.value = '';
  Promise.resolve(props.followupAction ? props.followupAction(text) : null)
    .then(() => {
      followupText.value = '';
    })
    .catch((error) => {
      actionError.value = error?.message || '跟进保存失败';
    })
    .finally(() => {
      followupSaving.value = false;
    });
}

async function openStage() {
  activeTab.value = 'fields';
  moreOpen.value = false;
  stageOpen.value = true;
  await nextTick();
  if (!stageTarget.value) stageTarget.value = nextStages.value[0] || '';
  stagePanel.value?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  if (stageTarget.value) await preflightStageTarget(stageTarget.value);
}

async function openMore() {
  stageOpen.value = false;
  moreOpen.value = true;
  await nextTick();
  morePanel.value?.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function startFieldEdit() {
  moreOpen.value = false;
  activeTab.value = 'fields';
  editing.value = true;
}

function commitStage() {
  if (!stageTarget.value) {
    actionError.value = '请选择目标阶段。';
    return;
  }
  return preflightStageTarget(stageTarget.value);
}

async function preflightStageTarget(target = stageTarget.value) {
  if (!target) {
    actionError.value = '请选择目标阶段。';
    return null;
  }
  stagePreflighting.value = true;
  actionError.value = '';
  stagePreflight.value = null;
  try {
    const result = await lifecycle.preflightStage({
      toStage: target,
      expectedFromStage: stage.value,
    });
    stagePreflight.value = result;
    if (result?.allowed !== true) {
      const blockers = Array.isArray(result?.blockers) ? result.blockers : [];
      const missing = Array.isArray(result?.missing) ? result.missing : [];
      const details = [
        ...blockers.map((item) => item?.message || item?.code),
        ...missing.map((item) => (
          `缺少必填字段：${item?.label || item?.key || item?.field || '未命名字段'}`
        )),
      ].filter(Boolean);
      actionError.value = details.length
        ? [...new Set(details)].join('；')
        : '阶段预检未通过，请核对字段或当前阶段。';
    }
    return result;
  } catch (error) {
    actionError.value = error?.message || '阶段预检失败';
    return null;
  } finally {
    stagePreflighting.value = false;
  }
}

function executeStage() {
  const preflight = stagePreflight.value;
  if (!preflight?.allowed || !stageTarget.value || stageExecuting.value) {
    actionError.value = '阶段预检通过后才能确认推进。';
    return;
  }
  if (typeof props.stageAction !== 'function') {
    actionError.value = '阶段推进服务不可用，请刷新后重试。';
    return;
  }
  const preflightTarget = String(preflight.toStage || '').toUpperCase();
  const selectedTarget = String(stageTarget.value || '').toUpperCase();
  const preflightFrom = String(preflight.currentStage || stage.value || '').toUpperCase();
  if (
    preflightTarget !== selectedTarget
    || (preflightFrom && preflightFrom !== String(stage.value || '').toUpperCase())
  ) {
    stagePreflight.value = null;
    actionError.value = '阶段或预检目标已变化，请重新运行阶段预检。';
    return;
  }
  actionError.value = '';
  lifecycleNotice.value = '';
  stageExecuting.value = true;
  const target = stageTarget.value;
  const preflightMetadata = {
    expectedFromStage: preflight.currentStage || stage.value,
    expectedRevision: preflight.expectedRevision,
    snapshotHash: preflight.snapshotHash,
  };
  Promise.resolve(props.stageAction(target, preflightMetadata))
    .then((result) => {
      stageOpen.value = false;
      stagePreflight.value = null;
      lifecycleNotice.value = result?.replayed
        ? '同一操作已回放原阶段变更结果，没有重复写入。'
        : `商机已推进至${stageLabel(target)}。`;
    })
    .catch((error) => {
      actionError.value = error?.message || '阶段推进失败';
    })
    .finally(() => {
      stageExecuting.value = false;
    });
}

async function openStageWithTarget(target = '') {
  if (!target) {
    await openStage();
    return;
  }
  if (!nextStages.value.includes(target)) {
    actionError.value = `不能从${stageLabel(stage.value)}直接推进到${stageLabel(target)}`;
    return;
  }
  activeTab.value = 'fields';
  moreOpen.value = false;
  stageTarget.value = target;
  stagePreflight.value = null;
  stageOpen.value = true;
  await nextTick();
  stagePanel.value?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  await preflightStageTarget(target);
}

function openLostPanel() {
  moreOpen.value = false;
  stageOpen.value = false;
  lostOpen.value = true;
  lifecycleNotice.value = '';
}

function openRevivePanel() {
  moreOpen.value = false;
  stageOpen.value = false;
  reviveOpen.value = true;
  lifecycleNotice.value = '';
}

async function submitLost() {
  if (!lostReason.value) {
    actionError.value = '请选择丢单原因';
    return;
  }
  lifecycleBusy.value = true;
  actionError.value = '';
  try {
    const result = await lifecycle.markLost({
      reason: lostReason.value,
      note: lostNote.value,
      lostDate: lostDate.value,
    });
    lostOpen.value = false;
    const eventId = result?.id || result?.lostEventId || result?.eventId || '';
    const replayText = result?.eventReplayed || result?.replayed
      ? '同一请求已回放原丢单事件，没有重复写入。'
      : '已记录丢单原因，商机已进入结束态。';
    const remoteText = result?.remoteStageState && result.remoteStageState !== 'SYNCED'
      ? `远端阶段仍为${result.remoteStageState}，请稍后刷新核对。`
      : '';
    lifecycleNotice.value = `${replayText}${eventId ? `事件 ${eventId}。` : ''}${remoteText}`;
    emit('refresh', props.detail?.id);
    emit('changed');
  } catch (error) {
    actionError.value = error?.message || '丢单办理失败';
  } finally {
    lifecycleBusy.value = false;
  }
}

async function submitRevive() {
  lifecycleBusy.value = true;
  actionError.value = '';
  try {
    const result = await lifecycle.revive({
      restoreStage: reviveStage.value,
      note: reviveNote.value,
    });
    reviveOpen.value = false;
    const eventId = result?.reviveId || result?.id || result?.eventId || '';
    const replayText = result?.eventReplayed || result?.replayed
      ? '同一请求已回放原恢复事件，没有重复写入。'
      : '商机已恢复，原丢单记录仍保留在审计中。';
    const remoteText = result?.remoteStageState && result.remoteStageState !== 'SYNCED'
      ? `远端阶段仍为${result.remoteStageState}，请稍后刷新核对。`
      : '';
    lifecycleNotice.value = `${replayText}${eventId ? `事件 ${eventId}。` : ''}${remoteText}`;
    emit('refresh', props.detail?.id);
    emit('changed');
  } catch (error) {
    actionError.value = error?.message || '商机恢复失败';
  } finally {
    lifecycleBusy.value = false;
  }
}

async function openHandoffPanel() {
  moreOpen.value = false;
  stageOpen.value = false;
  handoffOpen.value = true;
  lifecycleNotice.value = '';
  if (!handoffStageOptions.value.includes(handoffTarget.value)) {
    handoffTarget.value = handoffStageOptions.value[0] || '';
  }
  await refreshHandoffPreview();
}

async function refreshHandoffPreview() {
  if (!handoffTarget.value) return;
  lifecycleBusy.value = true;
  actionError.value = '';
  try {
    handoffPreview.value = await lifecycle.previewHandoff({
      toStage: handoffTarget.value,
      candidateUserid: handoffCandidate.value,
    });
    if (!handoffCandidate.value && handoffCandidates.value.length === 1) {
      handoffCandidate.value = handoffCandidates.value[0].userid;
    }
  } catch (error) {
    handoffPreview.value = null;
    actionError.value = error?.message || '交接预检失败';
  } finally {
    lifecycleBusy.value = false;
  }
}

async function submitHandoff() {
  if (!handoffTarget.value) {
    actionError.value = '请选择目标阶段';
    return;
  }
  lifecycleBusy.value = true;
  actionError.value = '';
  try {
    const result = await lifecycle.createHandoff({
      toStage: handoffTarget.value,
      toUserid: handoffCandidate.value,
      materials: handoffMaterials.value,
      result: handoffResult.value,
      nextStep: handoffNextStep.value,
      reason: handoffReason.value,
      sourceRevision: props.detail?.revision ?? null,
      expectedAssignmentRevision: handoffPreview.value?.revision ?? null,
    });
    handoffOpen.value = false;
    lifecycleNotice.value = `交接单 ${result.handoffId || ''} 已发起，等待接收与提交生效。`;
    emit('refresh', props.detail?.id);
    emit('changed');
  } catch (error) {
    actionError.value = error?.message || '交接发起失败';
  } finally {
    lifecycleBusy.value = false;
  }
}

function changeTab(tab) {
  activeTab.value = tab;
  editing.value = false;
  actionError.value = '';
  if (tab === 'history') lifecycle.loadAudit().catch(() => {});
}

function reviewHistoryItem(item) {
  const diff = item?.diff || {};
  if (item?.type === 'sales_lost') return '标记商机丢单';
  if (item?.type === 'sales_revive') {
    return `恢复商机${diff.restoreStage ? `至 ${stageLabel(diff.restoreStage)}` : ''}`;
  }
  if (item?.type === 'field_change_draft') return '字段变更确认';
  if (item?.type === 'stage_handoff') {
    return `阶段交接${diff.fromStage || diff.toStage
      ? `：${diff.fromStage ? stageLabel(diff.fromStage) : '—'} → ${diff.toStage ? stageLabel(diff.toStage) : '—'}`
      : ''}`;
  }
  return `阶段变化：${diff.fromStage ? stageLabel(diff.fromStage) : '—'} → ${diff.toStage ? stageLabel(diff.toStage) : '—'}`;
}

function historyActor(item) {
  return item?.actorName
    || item?.actor_name
    || personName(item?.actorUserid || item?.actor_userid)
    || item?.createdBy
    || item?.created_by
    || '系统';
}

function personName(userid) {
  const id = String(userid || '').trim();
  if (!id) return '';
  const person = (props.staff || []).find((item) => String(item.userid || '') === id);
  return person?.name || '未识别成员';
}

function historyTime(item) {
  return item?.changedAt
    || item?.changed_at
    || item?.createdAt
    || item?.created_at
    || item?.at
    || null;
}

function historySource(item) {
  const source = item?.source || 'account';
  return historySources.find((entry) => entry.key === source)?.label || source;
}

function historyDescription(item) {
  const diff = item?.diff || {};
  if (item?.type === 'sales_lost') {
    const reason = LOST_REASON_OPTIONS.find((option) => option.value === diff.reason)?.label;
    return [reason || diff.reason, diff.note].filter(Boolean).join('；') || '已记录丢单原因';
  }
  if (item?.type === 'sales_revive') {
    return diff.note || `恢复至${diff.restoreStage ? stageLabel(diff.restoreStage) : '跟进阶段'}`;
  }
  if (item?.type === 'stage_handoff') {
    const payload = diff.payload || {};
    return payload.reason || diff.rejectionReason || item?.status || '阶段责任交接';
  }
  return diff.note || item?.reason || '业务操作已记录';
}

function historyChanges(item) {
  const rows = Array.isArray(item?.diff?.items) ? item.diff.items : [];
  return rows.map((change) => ({
    ...change,
    label: fieldMeta(catalog, change.field || change.key).label,
    before: historyValue(change.field || change.key, change.oldValue ?? change.old_value),
    after: historyValue(change.field || change.key, change.newValue ?? change.new_value),
  }));
}

function historyValue(key, value) {
  if (value == null || value === '') return '未填写';
  if (key === 'sourceCode' && String(value).toUpperCase() === 'WEB') return '网页录入';
  const field = fieldMeta(catalog, key);
  if (field.options?.length) return optionLabel(field, value);
  if (Array.isArray(value)) return value.map((item) => optionLabel(field, item)).join('、');
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(value))) {
    return key === 'entityId' ? '已关联签约主体' : '系统内部编号';
  }
  return String(value);
}

defineExpose({
  openStageWithTarget,
  openLostPanel,
  openHandoffPanel,
});
</script>

<template>
  <EntityDrawer
    :open="open"
    :title="detail?.name || '商机详情'"
    :subtitle="detail?.company || ''"
    :mobile="mobile"
    :hide-mobile-title="true"
    @close="$emit('close')"
  >
    <StateBlock v-if="detail?.loading" tone="loading" title="正在读取商机详情" />
    <StateBlock
      v-else-if="detail?.error"
      tone="error"
      title="商机详情加载失败"
      :description="detail.error"
      action-label="重试"
      @action="$emit('refresh', detail.id)"
    />
    <template v-else-if="detail">
      <div v-if="detail.partialErrors?.length" class="inline-alert partial" role="status">
        <AppIcon name="alert" :size="16" />
        <span>部分数据读取失败：{{ detail.partialErrors.join('；') }}</span>
      </div>
      <section class="detail-hero">
        <div class="detail-title-row">
          <div>
            <div class="detail-kicker">
              {{ detail.opportunityNumber || detail.profile?.projectNumber || detail.profile?.number || '商机' }}
              <StatusPill :tone="detail.stageProjectionUncertain ? 'warning' : 'blue'">
                {{ detail.stageProjectionUncertain ? '阶段待核实' : stageLabel(stage) }}
              </StatusPill>
            </div>
            <h3>{{ detail.name }}</h3>
            <p>
              <button
                v-if="detail.company"
                class="customer-link"
                type="button"
                @click="$emit('open-customer')"
              >{{ detail.company }}</button>
              <span v-else>未关联客户</span>
              · {{ moneyWan(detail.amountYuan, detail.amountHidden) }}
            </p>
          </div>
          <button
            v-if="activeTab === 'fields'"
            class="button secondary"
            type="button"
            :disabled="editableCount === 0"
            @click="editing = !editing"
          >
            <AppIcon :name="editing ? 'close' : 'edit'" :size="16" />
            {{ editing ? '取消编辑' : '编辑字段' }}
          </button>
        </div>
        <div class="stage-progress" aria-label="商机阶段进度">
          <span
            v-for="(item, index) in STAGE_ORDER.slice(0, 7)"
            :key="item"
            :class="{ active: index <= stageIndex, current: item === stage }"
          />
        </div>
        <div class="detail-metrics">
          <div><small>主维护人</small><strong>{{ detail.maintenanceOwnerName || '待分配' }}</strong></div>
          <div><small>下一步责任人</small><strong>{{ detail.nextActionOwnerName || personName(values.nextActionOwnerUserid) || '待分配' }}</strong></div>
          <div><small>下次跟进</small><strong :class="{ overdue: isOverdue(values.nextFollowupAt) }">{{ dateOnly(values.nextFollowupAt) }}</strong></div>
          <div><small>字段覆盖</small><strong>{{ filledCount }}/{{ readableCount }} 已填</strong></div>
        </div>
      </section>

      <nav class="detail-tabs" aria-label="商机详情页签">
        <button
          v-for="tab in ['fields', 'followups', 'solution', 'quotations', 'handoff', 'contracts', 'history']"
          :key="tab"
          type="button"
          :class="{ active: activeTab === tab }"
          @click.stop="changeTab(tab)"
        >
          {{ groupTabLabels[tab] }}
        </button>
      </nav>

      <div v-if="actionError" class="inline-alert" role="alert">
        <AppIcon name="alert" :size="16" />
        <span>{{ actionError }}</span>
      </div>
      <div v-if="lifecycleNotice" class="callout success-callout">
        <strong>办理结果</strong>
        <p>{{ lifecycleNotice }}</p>
      </div>

      <section v-if="activeTab === 'fields'" class="detail-fields-layout">
        <aside class="field-group-nav">
          <button
            v-for="group in groupDefinitions"
            :key="group.key"
            type="button"
            :class="{ active: activeGroup === group.key }"
            @click="activeGroup = group.key"
          >
            <span>{{ group.icon }}</span>
            <b>{{ group.label }}</b>
            <small>{{ group.fields.filter((field) => values[field.key] != null && values[field.key] !== '').length }}/{{ group.fields.length }}</small>
          </button>
        </aside>
        <div class="field-sheet">
          <div class="field-sheet-heading">
            <div>
              <p>业务字段 · {{ currentGroup.label }}</p>
              <span>可读 {{ readableCount }}/33 个，当前角色可编辑 {{ editableCount }} 个。</span>
            </div>
            <StatusPill tone="neutral">阶段 {{ stageLabel(stage) }}</StatusPill>
          </div>
          <div class="field-grid" :class="{ editing }">
            <label
              v-for="field in currentGroup.fields"
              :key="field.key"
              class="field-cell"
              :class="{ wide: ['requirementSummary', 'nextStep', 'remark', 'contractSummary'].includes(field.key) }"
            >
              <span class="field-label">
                {{ field.label }}
                <em v-if="field.key === 'amount'">（万元）</em>
                <em v-if="fieldEditable(field)">可编辑</em>
              </span>
              <template v-if="editing && fieldEditable(field)">
                <select
                  v-if="field.options?.length && field.type !== 'multiselect'"
                  :value="inputValue(field)"
                  @change="updateDraft(field, $event)"
                >
                  <option value="">请选择</option>
                  <option v-for="option in field.options" :key="option.code" :value="option.code">
                    {{ option.label }}
                  </option>
                </select>
                <textarea
                  v-else-if="['text','textarea'].includes(field.type) && ['requirementSummary','nextStep','remark','contractSummary'].includes(field.key)"
                  :value="inputValue(field)"
                  rows="3"
                  @input="updateDraft(field, $event)"
                />
                <input
                  v-else
                  :type="field.type === 'amount' || field.type === 'number' ? 'number' : field.type === 'date' ? 'date' : field.type === 'datetime' ? 'datetime-local' : 'text'"
                  :step="field.type === 'amount' || field.type === 'number' ? '0.01' : null"
                  :value="inputValue(field)"
                  @input="updateDraft(field, $event)"
                />
              </template>
              <template v-else>
                <strong :class="{ muted: displayValue(field) === '未填写' }">{{ displayValue(field) }}</strong>
                <small v-if="field.key === 'amount' && values.amount == null && fields?.amountHidden">当前岗位无金额查看权限</small>
              </template>
            </label>
          </div>
          <div v-if="activeGroup === 'basic' && contactRows.length" class="linked-contact-list">
            <div class="linked-contact-heading">
              <strong>商机联系人关系</strong>
              <span>来自 Twenty opportunityContacts</span>
            </div>
            <div class="linked-contact-items">
              <article v-for="contact in contactRows" :key="contact.id">
                <span class="avatar">{{ String(contact.name).slice(-2) }}</span>
                <div><strong>{{ contact.name }}</strong><small>{{ contact.title || '职务未填' }} · {{ contact.contactRole || '联系人' }}</small></div>
                <StatusPill v-if="contact.primary" tone="blue" compact>主要联系人</StatusPill>
              </article>
            </div>
          </div>
          <div v-if="editing" class="edit-bar">
            <span>保存先生成服务端差异快照，核对后再确认写入。</span>
            <button class="button ghost" type="button" @click="editing = false">取消</button>
            <button class="button primary" type="button" :disabled="saving" @click="saveChanges">
              {{ saving ? '生成提案中…' : '生成变更提案' }}
            </button>
          </div>
          <div v-if="pendingProposal" class="callout change-preview">
            <strong>待确认字段变更</strong>
            <p>待确认草稿 · 版本 {{ pendingProposal.revision }}</p>
            <div class="field-change-list">
              <article v-for="change in pendingProposal.changes" :key="change.key">
                <b>{{ fieldMeta(catalog, change.key).label }}</b>
                <span>{{ historyValue(change.key, change.oldValue) }}</span>
                <AppIcon name="chevron-right" :size="14" />
                <strong>{{ historyValue(change.key, change.newValue) }}</strong>
              </article>
            </div>
            <div class="stage-panel-actions">
              <button class="button ghost" type="button" :disabled="confirmingSave" @click="pendingProposal = null">继续修改</button>
              <button class="button primary" type="button" :disabled="confirmingSave" @click="confirmChanges">
                {{ confirmingSave ? '确认写入中…' : '确认并执行' }}
              </button>
            </div>
          </div>
        </div>
      </section>

      <section v-else-if="activeTab === 'followups'" class="detail-section">
        <div class="section-heading">
          <div><h4>跟进动态</h4><p>按当前商机权限读取，最近记录优先。</p></div>
        </div>
        <form v-if="canManage" class="followup-form" @submit.prevent="sendFollowup">
          <textarea v-model="followupText" rows="3" placeholder="记录本次沟通结论、客户反馈和下一步安排…" />
          <button class="button primary" type="submit" :disabled="followupSaving || !followupText.trim()">
            {{ followupSaving ? '保存中…' : '记录跟进' }}
          </button>
        </form>
        <p v-else class="readonly-note">当前岗位为只读访问，跟进记录由商机负责人维护。</p>
        <div v-if="latestFollowups.length" class="timeline">
          <article v-for="item in latestFollowups" :key="item.id" class="timeline-item">
            <span class="timeline-dot" />
            <div>
              <strong>{{ item.created_by || item.by || '业务人员' }}</strong>
              <small>{{ dateTime(item.at) }}</small>
              <p>{{ item.text }}</p>
            </div>
          </article>
        </div>
        <StateBlock v-else title="暂无跟进记录" description="记录第一次沟通后，动态会显示在这里。" />
      </section>

      <section v-else-if="activeTab === 'solution'" class="detail-section">
        <div class="section-heading">
          <div><h4>技术方案</h4><p>技术资料按方案、研发和项目范围授权，与商业报价分开。</p></div>
        </div>
        <div class="summary-grid">
          <div v-for="key in ['feasibility','solutionStatus','sampleStatus','procurementProcess']" :key="key" class="summary-cell">
            <small>{{ fieldMeta(catalog, key).label }}</small>
            <strong>{{ displayValue(fieldMeta(catalog, key)) }}</strong>
          </div>
        </div>
        <div class="callout">
          <strong>商业报价已独立管理</strong>
          <p>报价金额、明细、折扣、审核结论和输出版本转到“报价单”页签办理。</p>
        </div>
      </section>

      <section v-else-if="activeTab === 'quotations'" class="detail-section">
        <OpportunityQuotationPanel
          :opportunity-id="detail.id"
          :customer-id="detail.companyId || detail.company?.id || values.customerId || ''"
          :customer-name="detail.company || ''"
          :mobile="mobile"
        />
      </section>

      <section v-else-if="activeTab === 'handoff'" class="detail-section">
        <div class="section-heading">
          <div><h4>人员与交接</h4><p>主维护、决策负责人和下一步责任人在系统内分别保存。</p></div>
        </div>
        <div class="people-list">
          <article>
            <span class="avatar">{{ String(detail.maintenanceOwnerName || '待').slice(-2) }}</span>
            <div><small>主维护人</small><strong>{{ detail.maintenanceOwnerName || '待分配' }}</strong></div>
          </article>
          <article>
            <span class="avatar neutral">{{ String(detail.decisionOwnerName || '待').slice(-2) }}</span>
            <div><small>决策负责人</small><strong>{{ detail.decisionOwnerName || '未设置' }}</strong></div>
          </article>
          <article>
            <span class="avatar gold">{{ String(detail.nextActionOwnerName || '待').slice(-2) }}</span>
            <div><small>下一步责任人</small><strong>{{ detail.nextActionOwnerName || '待分配' }}</strong></div>
          </article>
        </div>
        <div class="intake-form">
          <label>
            主维护人
            <select
              :value="draft.maintenanceOwnerUserid || ''"
              :disabled="saving"
              @change="setOwnerDraft('maintenanceOwnerUserid', $event.target.value)"
            >
              <option value="">待分配</option>
              <option v-for="person in staff" :key="person.userid" :value="person.userid">
                {{ person.name }}{{ person.dept ? ` · ${person.dept}` : '' }}
              </option>
            </select>
          </label>
          <label>
            决策负责人
            <select
              :value="draft.decisionOwnerUserid || ''"
              :disabled="saving"
              @change="setOwnerDraft('decisionOwnerUserid', $event.target.value)"
            >
              <option value="">待分配</option>
              <option v-for="person in staff" :key="person.userid" :value="person.userid">
                {{ person.name }}{{ person.dept ? ` · ${person.dept}` : '' }}
              </option>
            </select>
          </label>
          <button class="button secondary" type="button" :disabled="saving" @click="saveChanges">
            {{ saving ? '保存中…' : '保存负责人变更' }}
          </button>
        </div>
        <div v-if="pendingProposal" class="callout change-preview">
          <strong>待确认负责人变更</strong>
          <p>待确认草稿 · 版本 {{ pendingProposal.revision }}</p>
          <div class="field-change-list">
            <article v-for="change in pendingProposal.changes" :key="change.key">
              <b>{{ fieldMeta(catalog, change.key).label }}</b>
              <span>{{ historyValue(change.key, change.oldValue) }}</span>
              <AppIcon name="chevron-right" :size="14" />
              <strong>{{ historyValue(change.key, change.newValue) }}</strong>
            </article>
          </div>
          <div class="stage-panel-actions">
            <button class="button ghost" type="button" :disabled="confirmingSave" @click="pendingProposal = null">继续修改</button>
            <button class="button primary" type="button" :disabled="confirmingSave" @click="confirmChanges">
              {{ confirmingSave ? '确认写入中…' : '确认并执行' }}
            </button>
          </div>
        </div>
        <div class="callout">
          <strong>当前待办</strong>
          <p>{{ values.nextStep || '尚未填写下一步动作' }}</p>
          <small>{{ dateOnly(values.nextFollowupAt) }}</small>
        </div>
      </section>

      <section v-else-if="activeTab === 'contracts'" class="detail-section">
        <div class="section-heading">
          <div><h4>关联合同</h4><p>合同金额按财务权限展示，核验状态与履约状态分开。</p></div>
        </div>
        <div v-if="linkedContracts.length" class="contract-mini-list">
          <article v-for="contract in linkedContracts" :key="contract.id">
            <div><strong>{{ contract.contract_no }}</strong><small>{{ contract.customer || '未关联客户' }}</small></div>
            <StatusPill :tone="contract.verification_status === 'VERIFIED' ? 'green' : 'neutral'">
              {{ contract.verification_status || '未核验' }}
            </StatusPill>
            <b>{{ moneyFen(contract.amount_fen) }}</b>
          </article>
        </div>
        <div v-else class="summary-cell">
          <small>合同摘要</small>
          <strong>{{ values.contractSummary || '暂无可见合同' }}</strong>
        </div>
      </section>

      <section v-else class="detail-section">
        <div class="section-heading">
          <div><h4>统一操作历史</h4><p>阶段、丢单恢复、字段确认和交接按服务端审计时间线展示。</p></div>
        </div>
        <div v-if="lifecycle.auditError.value" class="inline-alert partial">
          <AppIcon name="alert" :size="16" />
          <span>{{ lifecycle.auditError.value }}</span>
        </div>
        <details v-if="historySourceRows.length" class="audit-sources" :open="lifecycle.audit.value.partial">
          <summary>
            五类历史来源
            <StatusPill :tone="lifecycle.audit.value.partial ? 'red' : 'green'">
              {{ lifecycle.audit.value.partial ? '部分读取' : '全部完成' }}
            </StatusPill>
          </summary>
          <small v-if="lifecycle.audit.value.dataTime">
            数据时间 {{ dateTime(lifecycle.audit.value.dataTime) }}
          </small>
          <p v-for="source in historySourceRows" :key="source.key">
            <b>{{ source.label }}</b>
            <StatusPill :tone="source.ok === false ? 'red' : source.ok === true ? 'green' : 'neutral'">
              {{ source.ok === false
                ? '读取失败'
                : source.ok === true
                  ? `${source.count || 0} 条`
                  : '未返回' }}
            </StatusPill>
            <span v-if="source.error">{{ source.error }}</span>
          </p>
        </details>
        <StateBlock v-if="lifecycle.auditLoading.value" tone="loading" title="正在汇总变更历史" />
        <template v-else>
        <div v-if="historyRows.length" class="timeline compact">
          <article v-for="(item, index) in historyRows" :key="item.id || item.actionId || `${item.type}:${index}`" class="timeline-item">
            <span class="timeline-dot" />
            <div>
              <strong>{{ reviewHistoryItem(item) }}</strong>
              <small>
                {{ dateTime(historyTime(item)) }} · {{ historyActor(item) }} · {{ historySource(item) }}
                · 对象 <code>{{ item.objectId || detail.id }}</code>
              </small>
              <p>{{ historyDescription(item) }}</p>
              <ul v-if="historyChanges(item).length">
                <li v-for="(change, changeIndex) in historyChanges(item)" :key="change.id || change.field || changeIndex">
                  <b>{{ change.label }}</b>
                  <span>{{ String(change.before ?? '未填写') }}</span>
                  <span aria-hidden="true">→</span>
                  <span>{{ String(change.after ?? '清空') }}</span>
                </li>
              </ul>
            </div>
          </article>
        </div>
        <StateBlock
          v-if="!historyRows.length"
          title="暂无变更历史"
          description="阶段推进、丢单恢复、字段确认和正式交接后会在这里保留审计记录。"
        />
        </template>
      </section>
    </template>

    <Teleport to="body" :disabled="!mobile">
      <div
        v-if="stageOpen"
        ref="stagePanel"
        class="stage-panel"
        :class="{ 'mobile-action-panel': mobile }"
      >
        <h4>推进商机阶段</h4>
        <p>先调用只读预检。只有预检通过后才能确认执行，避免失败后才回退。</p>
        <select v-model="stageTarget" :disabled="stagePreflighting || stageExecuting" @change="stagePreflight = null">
          <option value="">请选择目标阶段</option>
          <option v-for="item in nextStages" :key="item" :value="item">{{ stageLabel(item) }}</option>
        </select>
        <div v-if="stagePreflight" class="stage-preflight-summary" :class="{ blocked: stagePreflight.allowed !== true }">
          <StatusPill :tone="stagePreflight.allowed ? 'green' : 'red'">
            {{ stagePreflight.allowed ? '预检通过' : '预检阻断' }}
          </StatusPill>
          <p>当前 {{ stageLabel(stagePreflight.currentStage || stage) }} → 目标 {{ stageLabel(stagePreflight.toStage || stageTarget) }} · 预期版本 {{ stagePreflight.expectedRevision ?? '—' }}</p>
          <div v-if="stagePreflight.missing?.length" class="stage-preflight-fields">
            <b>缺少字段</b>
            <span v-for="field in stagePreflight.missing" :key="field.key || field.field || field">
              {{ field.label || field.key || field.field || field }}
            </span>
          </div>
          <ul v-if="stagePreflight.blockers?.length">
            <li v-for="blocker in stagePreflight.blockers" :key="`${blocker.code}:${blocker.field || ''}`">
              {{ blocker.message || blocker.code }}
            </li>
          </ul>
          <small v-if="stagePreflight.snapshotHash">快照 {{ stagePreflight.snapshotHash }}</small>
        </div>
        <div class="stage-panel-actions">
          <button class="button ghost" type="button" @click="stageOpen = false">取消</button>
          <button
            v-if="stagePreflight && stagePreflight.allowed !== true && stagePreflight.missing?.length"
            class="button ghost"
            type="button"
            :disabled="stagePreflighting || stageExecuting"
            @click="stageOpen = false; startFieldEdit()"
          >
            返回补全字段
          </button>
          <button class="button secondary" type="button" :disabled="stagePreflighting || stageExecuting || !stageTarget" @click="commitStage">
            {{ stagePreflighting ? '预检中…' : '运行阶段预检' }}
          </button>
          <button class="button primary" type="button" :disabled="stageExecuting || !stagePreflight?.allowed" @click="executeStage">
            {{ stageExecuting ? '执行中…' : '确认推进' }}
          </button>
        </div>
      </div>
    </Teleport>

    <Teleport to="body" :disabled="!mobile">
      <div
        v-if="moreOpen"
        ref="morePanel"
        class="stage-panel more-panel"
        :class="{ 'mobile-action-panel': mobile }"
      >
        <h4>更多操作</h4>
        <p>选择要进入的办理区域。</p>
        <div class="stage-panel-actions vertical">
          <button class="button secondary" type="button" @click="startFieldEdit">编辑业务字段</button>
          <button v-if="canRunHandoff" class="button secondary" type="button" @click="openHandoffPanel">按规则发起交接</button>
          <button v-if="isLost" class="button primary" type="button" @click="openRevivePanel">恢复商机</button>
          <button v-else-if="!isClosed" class="button danger" type="button" @click="openLostPanel">标记丢单</button>
          <button class="button secondary" type="button" @click="moreOpen = false; changeTab('followups')">查看跟进</button>
          <button class="button secondary" type="button" @click="moreOpen = false; changeTab('history')">查看操作记录</button>
          <button class="button ghost" type="button" @click="moreOpen = false">取消</button>
        </div>
      </div>
    </Teleport>

    <Teleport to="body" :disabled="!mobile">
      <div v-if="lostOpen" class="stage-panel lifecycle-panel" :class="{ 'mobile-action-panel': mobile }">
        <h4>标记商机丢单</h4>
        <p>提交后商机进入结束态。原因、说明和操作人进入审计，原阶段历史保留。</p>
        <label>
          <span>丢单原因 *</span>
          <select v-model="lostReason">
            <option value="">请选择原因</option>
            <option v-for="option in LOST_REASON_OPTIONS" :key="option.value" :value="option.value">{{ option.label }}</option>
          </select>
        </label>
        <label>
          <span>丢单日期</span>
          <input v-model="lostDate" type="date" />
        </label>
        <label>
          <span>复盘说明</span>
          <textarea v-model="lostNote" rows="3" placeholder="记录客户反馈、竞争对手和后续可恢复条件" />
        </label>
        <div class="stage-panel-actions">
          <button class="button ghost" type="button" :disabled="lifecycleBusy" @click="lostOpen = false">取消</button>
          <button class="button danger" type="button" :disabled="lifecycleBusy || !lostReason" @click="submitLost">
            {{ lifecycleBusy ? '提交中…' : '确认丢单' }}
          </button>
        </div>
      </div>
    </Teleport>

    <Teleport to="body" :disabled="!mobile">
      <div v-if="reviveOpen" class="stage-panel lifecycle-panel" :class="{ 'mobile-action-panel': mobile }">
        <h4>恢复丢单商机</h4>
        <p>系统保留原丢单原因和恢复记录，并按所选阶段重新进入销售流程。</p>
        <label>
          <span>恢复到阶段</span>
          <select v-model="reviveStage">
            <option v-for="option in RESTORE_STAGE_OPTIONS" :key="option.value" :value="option.value">{{ option.label }}</option>
          </select>
        </label>
        <label>
          <span>恢复说明</span>
          <textarea v-model="reviveNote" rows="3" placeholder="说明客户重新立项或恢复跟进的原因" />
        </label>
        <div class="stage-panel-actions">
          <button class="button ghost" type="button" :disabled="lifecycleBusy" @click="reviveOpen = false">取消</button>
          <button class="button primary" type="button" :disabled="lifecycleBusy" @click="submitRevive">
            {{ lifecycleBusy ? '恢复中…' : '确认恢复' }}
          </button>
        </div>
      </div>
    </Teleport>

    <Teleport to="body" :disabled="!mobile">
      <div v-if="handoffOpen" class="stage-panel lifecycle-panel handoff-panel" :class="{ 'mobile-action-panel': mobile }">
        <h4>按规则发起交接</h4>
        <p>发起交接不会立即修改负责人。接收人确认并提交生效后，责任才切换。</p>
        <label>
          <span>目标阶段</span>
          <select v-model="handoffTarget" @change="refreshHandoffPreview">
            <option v-for="item in handoffStageOptions" :key="item" :value="item">{{ stageLabel(item) }}</option>
          </select>
        </label>
        <div class="handoff-preview">
          <div class="section-heading compact">
            <div><strong>候选接收人</strong><small>按阶段分工规则和对象权限计算</small></div>
            <button class="text-button" type="button" :disabled="lifecycleBusy" @click="refreshHandoffPreview">重新预检</button>
          </div>
          <div v-if="lifecycleBusy" class="board-loading">正在校验规则与候选…</div>
          <StateBlock
            v-else-if="!handoffCandidates.length"
            title="当前没有明确候选"
            description="可以提交待分配交接，系统不会把负责人默认回退给发起人或老板。"
          />
          <template v-else>
            <label v-for="candidate in handoffCandidates" :key="candidate.userid" class="candidate-option">
              <input v-model="handoffCandidate" type="radio" :value="candidate.userid" />
              <span><strong>{{ candidate.name || '未识别成员' }}</strong><small>{{ candidate.reason || candidate.role || '规则候选' }}</small></span>
            </label>
          </template>
        </div>
        <label>
          <span>交接材料（逗号或换行分隔）</span>
          <textarea v-model="handoffMaterials" rows="2" placeholder="方案V2，报价单，客户确认记录" />
        </label>
        <label>
          <span>已完成结果</span>
          <textarea v-model="handoffResult" rows="2" placeholder="说明本阶段已完成的工作和结论" />
        </label>
        <label>
          <span>下一步动作</span>
          <input v-model="handoffNextStep" type="text" placeholder="接收人接手后要完成的动作" />
        </label>
        <label>
          <span>交接说明</span>
          <textarea v-model="handoffReason" rows="2" placeholder="可选：补充交接原因或风险" />
        </label>
        <div class="stage-panel-actions">
          <button class="button ghost" type="button" :disabled="lifecycleBusy" @click="handoffOpen = false">取消</button>
          <button class="button primary" type="button" :disabled="lifecycleBusy || !handoffTarget" @click="submitHandoff">
            {{ lifecycleBusy ? '提交中…' : handoffCandidate ? '发起交接' : '提交待分配交接' }}
          </button>
        </div>
      </div>
    </Teleport>

    <template #footer>
      <template v-if="canManage">
        <button class="button secondary" type="button" @click="changeTab('followups')">
          <AppIcon name="message" :size="16" /> 记跟进
        </button>
        <button v-if="isLost" class="button primary" type="button" @click="openRevivePanel">
          恢复商机
        </button>
        <button v-else-if="isClosed" class="button secondary" type="button" disabled>
          已关闭
        </button>
        <button v-else class="button secondary" type="button" @click="openStage">
          推进阶段
        </button>
        <button class="button primary" type="button" @click="openMore">
          <AppIcon name="more" :size="16" /> 更多
        </button>
      </template>
      <span v-else class="readonly-note">只读视图</span>
    </template>
  </EntityDrawer>
</template>

<style scoped>
.readonly-note {
  margin: 10px 0 0;
  color: var(--text-soft, #69758a);
  font-size: 12px;
  line-height: 1.6;
}

.audit-sources {
  margin: 0 0 14px;
  padding: 11px 12px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: #f8fafc;
}

.audit-sources summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  color: var(--text);
  cursor: pointer;
  font-size: 11px;
  font-weight: 700;
}

.audit-sources > small {
  display: block;
  margin-top: 7px;
  color: var(--text-faint);
  font-size: 9.5px;
}

.audit-sources p {
  display: grid;
  grid-template-columns: minmax(90px, 0.8fr) auto minmax(0, 2fr);
  align-items: center;
  gap: 8px;
  margin: 9px 0 0;
}

.audit-sources p b {
  color: var(--text);
  font-size: 10.5px;
}

.audit-sources p span:not(.status-pill) {
  color: var(--text-faint);
  font-size: 9.5px;
  line-height: 1.5;
}

.timeline-item code {
  padding: 1px 4px;
  border-radius: 4px;
  background: #eef3f8;
  color: #44546a;
  font-size: 9px;
}

.timeline-item ul {
  display: grid;
  gap: 4px;
  margin: 8px 0 0;
  padding: 0;
  list-style: none;
}

.timeline-item li {
  display: grid;
  grid-template-columns: minmax(80px, auto) minmax(0, 1fr) auto minmax(0, 1fr);
  gap: 6px;
  align-items: center;
  padding: 6px 8px;
  border-radius: 6px;
  background: #f7f9fc;
  color: #526077;
  font-size: 10px;
}

.stage-preflight-summary {
  display: grid;
  gap: 8px;
  margin-top: 10px;
  padding: 10px;
  border: 1px solid #b8dfc9;
  border-radius: 7px;
  background: #f2fbf6;
}

.stage-preflight-summary.blocked {
  border-color: #efc5c0;
  background: #fff7f6;
}

.stage-preflight-summary .status-pill {
  width: fit-content;
}

.stage-preflight-summary p,
.stage-preflight-summary ul {
  margin: 0;
}

.stage-preflight-summary ul {
  display: grid;
  gap: 4px;
  padding-left: 18px;
  color: #7f3130;
  font-size: 10.5px;
  line-height: 1.55;
}

.stage-preflight-summary small {
  overflow-wrap: anywhere;
  color: var(--text-faint);
  font-size: 9px;
}

.stage-preflight-fields {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}

.stage-preflight-fields b {
  color: #8b3d36;
  font-size: 10px;
}

.stage-preflight-fields span {
  padding: 3px 7px;
  border-radius: 999px;
  background: #fff;
  color: #8b3d36;
  box-shadow: inset 0 0 0 1px #efceca;
  font-size: 9.5px;
}

@media (max-width: 640px) {
  .audit-sources p,
  .timeline-item li {
    grid-template-columns: minmax(0, 1fr);
  }

  .timeline-item small {
    display: block;
    margin: 5px 0 0;
    line-height: 1.6;
  }
}
</style>
