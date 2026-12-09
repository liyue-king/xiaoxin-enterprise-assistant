<script setup>
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
} from 'vue';
import AppIcon from './AppIcon.vue';
import { apiGet, apiPost } from '../api.js';

const props = defineProps({
  actorUserid: { type: String, default: '' },
  actorName: { type: String, default: '' },
  mobile: { type: Boolean, default: false },
});

const emit = defineEmits(['completed']);

const open = ref(false);
const input = ref('');
const sending = ref(false);
const polling = ref(false);
const error = ref('');
const messages = ref([]);
const thread = ref(null);
const inputElement = ref(null);
const activeRun = ref(null);
const conversationId = ref('');
const authEpoch = ref(0);
const panelPosition = ref(null);
const launcherPosition = ref({ right: 24, bottom: 24 });
const panelStyle = computed(() => (
  panelPosition.value
    ? {
        left: `${panelPosition.value.x}px`,
        top: `${panelPosition.value.y}px`,
        right: 'auto',
        bottom: 'auto',
      }
    : {}
));
const launcherStyle = computed(() => ({
  right: `${launcherPosition.value.right}px`,
  bottom: `${launcherPosition.value.bottom}px`,
}));
let autoHideTimer = null;
let dragState = null;
let suppressLauncherClick = false;
const AUTO_HIDE_MS = 45000;

const terminalStatuses = new Set(['COMPLETED', 'AWAITING_INPUT', 'FAILED', 'UNKNOWN', 'CANCELLED']);
const confirmationActions = new Set(['agent_confirm', 'confirm_draft', 'cancel_draft']);

const busy = computed(() => sending.value || polling.value);
const conversationStorageKey = computed(() => (
  props.actorUserid ? `xiaoxin.workspace.v2.conversation.${props.actorUserid}` : ''
));

function randomId(prefix) {
  let value = '';
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      value = crypto.randomUUID().replace(/-/g, '');
    }
  } catch {
    value = '';
  }
  if (!value) value = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
  return `${prefix}-${value}`;
}

function ensureConversation() {
  if (!props.actorUserid) return '';
  if (conversationId.value) return conversationId.value;
  try {
    conversationId.value = sessionStorage.getItem(conversationStorageKey.value) || '';
  } catch {
    conversationId.value = '';
  }
  if (!conversationId.value) {
    conversationId.value = randomId('conv');
    try {
      sessionStorage.setItem(conversationStorageKey.value, conversationId.value);
    } catch {
      // Session storage is optional.
    }
  }
  return conversationId.value;
}

function safeText(value, max = 4000) {
  if (value == null) return '';
  const text = typeof value === 'string'
    ? value
    : (typeof value === 'number' || typeof value === 'boolean' ? String(value) : '');
  const clean = text
    .replace(/\r\n?/g, '\n')
    .replace(/```[A-Za-z0-9_-]*\n?/g, '')
    .replace(/```/g, '')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function actionLabel(action) {
  return safeText(action?.label || action?.title || '打开', 40);
}

function safeHref(value) {
  const href = String(value || '');
  if (!href) return '';
  if (href.startsWith('/')) return href;
  try {
    const url = new URL(href, location.origin);
    return ['http:', 'https:'].includes(url.protocol) ? url.href : '';
  } catch {
    return '';
  }
}

function normalizeView(reply) {
  if (reply == null) {
    return {
      kind: 'error',
      status: 'error',
      title: '没有收到回复',
      summary: '请重新发送一次。',
      fields: [],
      items: [],
      actions: [],
      links: [],
    };
  }
  if (typeof reply === 'string') {
    return {
      kind: 'answer',
      status: 'completed',
      title: '小新',
      summary: safeText(reply),
      fields: [],
      items: [],
      actions: [],
      links: [],
    };
  }
  const fields = Array.isArray(reply.fields)
    ? reply.fields
      .map((field) => ({
        label: safeText(field?.label || field?.name, 80),
        before: safeText(field?.before, 240),
        after: safeText(field?.after ?? field?.value ?? field?.text, 500),
      }))
      .filter((field) => field.label)
    : [];
  const items = Array.isArray(reply.items)
    ? reply.items
      .map((item) => (
        typeof item === 'string'
          ? { title: safeText(item, 160), detail: '' }
          : {
            title: safeText(item?.title || item?.label || item?.name, 160),
            detail: safeText(item?.detail || item?.summary, 300),
          }
      ))
      .filter((item) => item.title)
    : [];
  const actions = Array.isArray(reply.actions)
    ? reply.actions
      .filter((action) => action && typeof action === 'object')
      .map((action) => ({
        ...action,
        // 后端契约使用 type，旧网关使用 action；两种都归一成 action，
        // 否则确认卡会被当成普通按钮，点击后只会重复发送文字。
        action: String(action.action || action.type || ''),
      }))
    : [];
  const links = Array.isArray(reply.links)
    ? reply.links
      .map((link) => ({
        title: safeText(link?.title || link?.label || '打开链接', 80),
        url: safeHref(link?.url),
      }))
      .filter((link) => link.url)
    : [];
  return {
    kind: String(reply.kind || 'answer'),
    status: String(reply.status || 'completed'),
    title: safeText(reply.title, 120) || '小新',
    summary: safeText(reply.body || reply.summary, 4000),
    fields,
    items,
    actions,
    links,
  };
}

function visibleActions(view) {
  return (view?.actions || []).filter((action) => (
    !confirmationActions.has(String(action?.action || ''))
  ));
}

function needsConfirmation(view) {
  return Boolean(
    view?.status === 'awaiting_confirmation'
    && view?.kind === 'confirmation'
    && (view.actions || []).some((action) => (
      confirmationActions.has(String(action?.action || ''))
      && String(action?.objectId || action?.draftId || action?.confirmationId || '').trim()
    )),
  );
}

function runAction(action) {
  if (!action) return;
  if (action.action === 'open_file' && action.objectId) {
    window.location.assign(`/api/files/${encodeURIComponent(String(action.objectId))}/download`);
    return;
  }
  return sendTurn(actionLabel(action));
}

function confirmationRequest(view, confirmationAction) {
  const actions = Array.isArray(view?.actions) ? view.actions : [];
  const wanted = confirmationAction === 'cancel'
    ? ['cancel_draft', 'agent_confirm', 'cancel']
    : ['confirm_draft', 'agent_confirm'];
  const action = wanted
    .map((type) => actions.find((candidate) => candidate?.action === type))
    .find(Boolean);
  const confirmationId = String(
    action?.draftId || action?.objectId || action?.confirmationId || '',
  ).trim();
  if (!action || !confirmationId) {
    throw new Error('这张确认卡已失效，请重新发起操作。');
  }
  const dshDraft = ['confirm_draft', 'cancel_draft'].includes(action.action);
  if (!dshDraft) return { confirmationId, confirmationAction };
  const confirmationRevision = Number(action.expectedRevision);
  const confirmationRunId = String(action.runId || '').trim();
  if (!Number.isInteger(confirmationRevision) || confirmationRevision < 0 || !confirmationRunId) {
    throw new Error('草稿版本信息不完整，请重新查看后再确认。');
  }
  return {
    confirmationId,
    confirmationAction,
    confirmationRevision,
    confirmationRunId,
  };
}

function statusLabel(status) {
  return {
    awaiting_confirmation: '待确认',
    awaiting_input: '待补充',
    awaiting_receipt: '待回执',
    awaiting_approval: '待审批',
    processing: '处理中',
    queued: '排队中',
    updated: '已更新',
    completed: '已完成',
    collecting: '待补全',
    cancelled: '已取消',
    partial: '部分完成',
    retryable_error: '可重试',
    conflict: '请求冲突',
    denied: '无权限',
    unknown: '待核查',
    failed: '未完成',
    ok: '完成',
    error: '未完成',
  }[status] || '';
}

function projectReplyForRun(reply, run) {
  const serverReply = run?.reply && typeof run.reply === 'object' ? run.reply : null;
  if (serverReply) return { ...reply, ...serverReply, runId: serverReply.runId || run.id };
  const result = run?.result || {};
  const status = String(run?.status || '').toUpperCase();
  if (status === 'COMPLETED') {
    return {
      ...reply,
      kind: 'answer',
      status: 'completed',
      title: result.title || '小新',
      summary: result.summary || result.finalResponse || '任务已完成。',
      runId: run.id,
    };
  }
  if (status === 'AWAITING_INPUT') {
    return {
      ...reply,
      kind: 'clarification',
      status: 'awaiting_input',
      title: result.title || '需要补充信息',
      summary: result.summary || '请补充必要信息。',
      runId: run.id,
    };
  }
  if (status === 'CANCELLED') {
    return {
      ...reply,
      kind: 'answer',
      status: 'cancelled',
      title: '已取消',
      summary: '本次任务已取消。取消前已发起的业务写入请以实际记录为准。',
      runId: run.id,
    };
  }
  if (status === 'UNKNOWN') {
    return {
      ...reply,
      kind: 'error',
      status: 'unknown',
      title: '执行结果待核查',
      summary: '运行中断，部分业务数据可能已经写入。请先核对业务记录，勿直接重复提交。',
      runId: run.id,
    };
  }
  return {
    ...reply,
    kind: 'error',
    status: 'retryable_error',
    title: '本次暂未完成',
    summary: run?.errorCode === 'MODEL_TIMEOUT'
      ? '模型响应超时，请稍后重试。'
      : '模型服务暂时不可用，请稍后重试。',
    runId: run?.id,
  };
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function resolveRun(reply, epoch) {
  if (reply?.status !== 'processing' || !reply?.runId) return reply;
  const runId = String(reply.runId);
  activeRun.value = { id: runId, status: 'PROCESSING', cancelling: false };
  polling.value = true;
  scrollToBottom();
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    await wait(900);
    if (epoch !== authEpoch.value) throw Object.assign(new Error('会话已切换'), { name: 'AbortError' });
    const response = await apiGet(
      `/api/agent/runs/${encodeURIComponent(runId)}?conversationId=${encodeURIComponent(ensureConversation())}`,
    );
    const run = response?.run;
    if (!run) throw new Error('运行状态读取失败');
    activeRun.value = {
      id: run.id || runId,
      status: String(run.status || '').toUpperCase(),
      cancelling: false,
    };
    if (terminalStatuses.has(String(run.status || '').toUpperCase())) {
      activeRun.value = null;
      polling.value = false;
      return projectReplyForRun(reply, run);
    }
  }
  throw new Error('运行超过 3 分钟，请稍后继续查看。');
}

async function scrollToBottom() {
  await nextTick();
  if (thread.value) thread.value.scrollTop = thread.value.scrollHeight;
}

async function sendTurn(textOverride = null, confirmation = null) {
  if (!props.actorUserid || sending.value) return;
  const text = String(textOverride == null ? input.value : textOverride).trim();
  if (!text) {
    error.value = '请输入要查询或办理的内容。';
    return;
  }
  const epoch = authEpoch.value;
  const conversation = ensureConversation();
  const messageId = randomId('msg');
  const userMessage = {
    id: randomId('local'),
    role: 'user',
    text,
    time: new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }),
  };
  messages.value.push(userMessage);
  if (textOverride == null) input.value = '';
  sending.value = true;
  error.value = '';
  scrollToBottom();
  try {
    const response = await apiPost('/api/assistant/turn', {
      text,
      conversationId: conversation,
      messageId,
      actorUserId: props.actorUserid,
      ...(confirmation || {}),
    });
    if (epoch !== authEpoch.value) return;
    if (!response?.reply) throw new Error(response?.message || '小新暂未返回结果');
    const reply = await resolveRun(response.reply, epoch);
    if (epoch !== authEpoch.value) return;
    const view = normalizeView(reply);
    messages.value.push({
      id: randomId('reply'),
      role: 'assistant',
      view,
      time: new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }),
    });
    emit('completed', { text, reply });
  } catch (caught) {
    if (caught?.name !== 'AbortError' && epoch === authEpoch.value) {
      error.value = `小新暂时没有完成这次请求：${caught.message || caught}`;
    }
  } finally {
    if (epoch === authEpoch.value) {
      sending.value = false;
      polling.value = false;
      activeRun.value = null;
      scrollToBottom();
      scheduleAutoHide();
    }
  }
}

async function submitConfirmation(message, action) {
  try {
    const confirmation = confirmationRequest(message?.view, action);
    await sendTurn(action === 'cancel' ? '取消' : '确认', confirmation);
  } catch (caught) {
    error.value = caught.message || '确认信息无效';
  }
}

function openPanel() {
  if (!props.actorUserid) return;
  ensureConversation();
  open.value = true;
  error.value = '';
  scheduleAutoHide();
  scrollToBottom();
  nextTick(() => inputElement.value?.focus());
}

function handleLauncherClick() {
  if (suppressLauncherClick) {
    suppressLauncherClick = false;
    return;
  }
  openPanel();
}

function closePanel() {
  open.value = false;
  clearAutoHide();
  try {
    document.body.classList.remove('assistant-panel-open');
  } catch {
    // Body may be unavailable during teardown.
  }
}

function clearAutoHide() {
  if (autoHideTimer) {
    clearTimeout(autoHideTimer);
    autoHideTimer = null;
  }
}

function scheduleAutoHide() {
  clearAutoHide();
  if (!open.value || props.mobile) return;
  autoHideTimer = setTimeout(() => {
    if (open.value && !busy.value) closePanel();
  }, AUTO_HIDE_MS);
}

function touchPanel() {
  if (open.value) scheduleAutoHide();
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function startPanelDrag(event) {
  if (props.mobile) return;
  if (event?.target?.closest?.('button, input, textarea, select, a, label')) return;
  const panel = event?.currentTarget?.closest?.('.assistant-panel');
  if (!panel) return;
  const rect = panel.getBoundingClientRect();
  panelPosition.value = { x: rect.left, y: rect.top };
  dragState = {
    type: 'panel',
    offsetX: event.clientX - rect.left,
    offsetY: event.clientY - rect.top,
  };
  window.addEventListener('pointermove', onPointerMove, { passive: false });
  window.addEventListener('pointerup', stopDrag, { once: true });
  event.preventDefault();
}

function startLauncherDrag(event) {
  if (props.mobile) return;
  dragState = {
    type: 'launcher',
    startX: event.clientX,
    startY: event.clientY,
    right: launcherPosition.value.right,
    bottom: launcherPosition.value.bottom,
    moved: false,
  };
  suppressLauncherClick = false;
  window.addEventListener('pointermove', onPointerMove, { passive: false });
  window.addEventListener('pointerup', stopDrag, { once: true });
  event.preventDefault();
}

function onPointerMove(event) {
  if (!dragState) return;
  if (dragState.type === 'panel') {
    const width = Math.min(430, window.innerWidth - 16);
    const height = Math.min(680, window.innerHeight - 16);
    panelPosition.value = {
      x: clamp(event.clientX - dragState.offsetX, 8, Math.max(8, window.innerWidth - width - 8)),
      y: clamp(event.clientY - dragState.offsetY, 8, Math.max(8, window.innerHeight - height - 8)),
    };
  } else if (dragState.type === 'launcher') {
    const dx = event.clientX - dragState.startX;
    const dy = event.clientY - dragState.startY;
    if (Math.abs(dx) > 4 || Math.abs(dy) > 4) dragState.moved = true;
    launcherPosition.value = {
      right: clamp(dragState.right - dx, 8, window.innerWidth - 120),
      bottom: clamp(dragState.bottom - dy, 8, window.innerHeight - 70),
    };
  }
  event.preventDefault();
}

function stopDrag() {
  if (dragState?.type === 'launcher' && dragState.moved) suppressLauncherClick = true;
  if (dragState?.type === 'panel') {
    // 拖动结束时浏览器仍会补发 click；阻止它落到遮罩层触发“点外部关闭”。
    const swallowClick = (event) => {
      event.stopPropagation();
      event.preventDefault();
      window.removeEventListener('click', swallowClick, true);
    };
    window.addEventListener('click', swallowClick, true);
    setTimeout(() => window.removeEventListener('click', swallowClick, true), 0);
  }
  dragState = null;
  window.removeEventListener('pointermove', onPointerMove);
}

function resetConversation() {
  authEpoch.value += 1;
  conversationId.value = randomId('conv');
  try {
    sessionStorage.setItem(conversationStorageKey.value, conversationId.value);
  } catch {
    // Session storage is optional.
  }
  messages.value = [];
  input.value = '';
  error.value = '';
  sending.value = false;
  polling.value = false;
  activeRun.value = null;
  nextTick(() => inputElement.value?.focus());
}

function onEscape(event) {
  if (event?.key === 'Escape' && open.value) closePanel();
}

function onEnter(event) {
  if (event?.isComposing) return;
  if (event?.shiftKey) return;
  event?.preventDefault();
  sendTurn();
}

onMounted(() => {
  window.addEventListener('keydown', onEscape);
});

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onEscape);
  window.removeEventListener('pointermove', onPointerMove);
  clearAutoHide();
  authEpoch.value += 1;
  closePanel();
});
</script>

<template>
  <button
    v-if="!open"
    class="assistant-launcher"
    :class="{ mobile }"
    :style="launcherStyle"
    type="button"
    aria-label="打开小新助手"
    title="拖动可移动位置，点击打开"
    @pointerdown="startLauncherDrag"
    @click="handleLauncherClick"
  >
    <span class="assistant-launcher-mark">新</span>
    <span class="assistant-launcher-copy">
      <b>小新</b>
      <small>随时帮你办理</small>
    </span>
  </button>

  <Teleport to="body">
    <Transition name="assistant-panel">
      <div v-if="open" class="assistant-panel-layer" :class="{ mobile }" @click.self="closePanel">
        <aside class="assistant-panel" :style="panelStyle" role="dialog" aria-modal="true" aria-label="小新助手" @pointerdown="touchPanel">
          <header class="assistant-panel-head assistant-drag-handle" title="按住拖动小新助手" @pointerdown="startPanelDrag">
            <span class="assistant-panel-mark">新</span>
            <div>
              <h2>小新</h2>
              <p><i /> 在线 · 与企微 Bot 同一权限</p>
            </div>
            <button type="button" class="assistant-head-action" @click="resetConversation">新对话</button>
            <button type="button" class="assistant-close" aria-label="关闭小新助手" @click="closePanel">
              <AppIcon name="close" :size="18" />
            </button>
          </header>

          <div ref="thread" class="assistant-thread" aria-live="polite">
            <section v-if="!messages.length" class="assistant-welcome">
              <span>CRM · PROJECT · BOT</span>
              <h3>今天要推进什么？</h3>
              <p>可以直接描述客户、商机或项目。写入前会先展示确认卡。</p>
              <div class="assistant-quick">
                <button type="button" @click="sendTurn('导入新客户')">导入新客户</button>
                <button type="button" @click="sendTurn('查一下我的商机，告诉我哪些需要优先跟进')">查看商机</button>
                <button type="button" @click="sendTurn('今天需要我处理什么？')">今日待办</button>
              </div>
            </section>

            <article
              v-for="message in messages"
              :key="message.id"
              class="assistant-message"
              :class="message.role === 'user' ? 'is-user' : 'is-assistant'"
            >
              <div class="assistant-message-meta">
                <span>{{ message.role === 'user' ? (actorName || '我') : '小新' }}</span>
                <time>{{ message.time }}</time>
              </div>
              <p v-if="message.role === 'user'" class="assistant-user-text">{{ message.text }}</p>
              <section
                v-else
                class="assistant-result-card"
                :class="`status-${message.view.status || 'completed'}`"
              >
                <header>
                  <span v-if="statusLabel(message.view.status) && !['completed', 'ok'].includes(message.view.status)">{{ statusLabel(message.view.status) }}</span>
                  <strong>{{ message.view.title }}</strong>
                </header>
                <p v-if="message.view.summary" class="assistant-summary">{{ message.view.summary }}</p>
                <dl v-if="message.view.fields.length" class="assistant-fields">
                  <template v-for="(field, index) in message.view.fields" :key="`field-${index}`">
                    <dt>{{ field.label }}</dt>
                    <dd>
                      <s v-if="field.before">{{ field.before }}</s>
                      <span v-if="field.before">→</span>
                      {{ field.after || '—' }}
                    </dd>
                  </template>
                </dl>
                <div v-if="message.view.items.length" class="assistant-items">
                  <div v-for="(item, index) in message.view.items" :key="`item-${index}`">
                    <b>{{ item.title }}</b>
                    <span v-if="item.detail">{{ item.detail }}</span>
                  </div>
                </div>
                <div v-if="visibleActions(message.view).length" class="assistant-actions">
                  <button
                    v-for="(action, index) in visibleActions(message.view)"
                    :key="`action-${index}`"
                    type="button"
                    @click="runAction(action)"
                  >{{ actionLabel(action) }}</button>
                </div>
                <div v-if="message.view.links.length" class="assistant-links">
                  <a
                    v-for="(link, index) in message.view.links"
                    :key="`link-${index}`"
                    :href="link.url"
                    rel="noopener"
                  >{{ link.title }}</a>
                </div>
                <div v-if="needsConfirmation(message.view)" class="assistant-hitl">
                  <p>写入操作需由你确认。确认前不会改动业务数据。</p>
                  <div>
                    <button type="button" :disabled="busy" @click="submitConfirmation(message, 'cancel')">取消</button>
                    <button type="button" class="primary" :disabled="busy" @click="submitConfirmation(message, 'confirm')">确认执行</button>
                  </div>
                </div>
              </section>
            </article>

            <div v-if="busy" class="assistant-thinking" role="status">
              <span><i /><i /><i /></span>
              <p>{{ polling ? '正在理解并校验权限…' : '正在提交任务…' }}</p>
              <small v-if="activeRun">{{ activeRun.status === 'PROCESSING' ? '可继续等待本次 DSH 运行完成' : activeRun.status }}</small>
            </div>
            <div v-if="error" class="assistant-error" role="alert">
              <span>{{ error }}</span>
              <button type="button" @click="error = ''">关闭</button>
            </div>
          </div>

          <form class="assistant-compose" @submit.prevent="sendTurn()">
            <textarea
              ref="inputElement"
              v-model="input"
              rows="2"
              placeholder="描述你要查询或办理的事项…"
              :disabled="busy"
              @input="touchPanel"
              @keydown.enter.exact="onEnter"
            />
            <button type="submit" :disabled="busy || !input.trim()" aria-label="发送消息">
              <AppIcon name="arrow-up" :size="18" />
            </button>
            <small>Enter 发送 · Shift + Enter 换行</small>
          </form>
        </aside>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.assistant-launcher {
  position: fixed;
  right: 24px;
  bottom: 28px;
  z-index: 160;
  min-width: 154px;
  height: 54px;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 16px 0 9px;
  border: 1px solid rgba(255, 255, 255, 0.18);
  border-radius: 999px;
  background: linear-gradient(135deg, #173e38, #0d2e2a);
  color: #fff;
  box-shadow: 0 16px 36px rgba(8, 36, 32, 0.28);
  cursor: grab;
  touch-action: none;
}

.assistant-launcher:active {
  cursor: grabbing;
}

.assistant-launcher-mark,
.assistant-panel-mark {
  display: grid;
  place-items: center;
  border-radius: 50%;
  background: #e5bc62;
  color: #143b35;
  font-family: "Songti SC", serif;
  font-weight: 800;
}

.assistant-launcher-mark {
  width: 38px;
  height: 38px;
  font-size: 16px;
}

.assistant-launcher-copy {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
}

.assistant-launcher-copy b {
  font-size: 13px;
}

.assistant-launcher-copy small {
  margin-top: 2px;
  color: #bfd0cc;
  font-size: 9.5px;
}

.assistant-panel-layer {
  position: fixed;
  inset: 0;
  z-index: 300;
  display: flex;
  align-items: flex-end;
  justify-content: flex-end;
  padding: 20px;
  background: rgba(14, 28, 40, 0.28);
  backdrop-filter: blur(3px);
}

.assistant-panel {
  width: min(430px, calc(100vw - 40px));
  height: min(720px, calc(100vh - 40px));
  display: grid;
  grid-template-rows: auto minmax(0, 1fr) auto;
  overflow: hidden;
  border: 1px solid rgba(255, 255, 255, 0.62);
  border-radius: 16px;
  background: #f7f9fc;
  box-shadow: 0 30px 80px rgba(10, 27, 35, 0.3);
}

.assistant-panel-head {
  min-height: 72px;
  display: flex;
  align-items: center;
  gap: 11px;
  padding: 13px 14px;
  background: linear-gradient(135deg, #153f39, #0b2d2a);
  color: #fff;
}

.assistant-drag-handle {
  cursor: grab;
  touch-action: none;
}

.assistant-drag-handle:active {
  cursor: grabbing;
}

.assistant-panel-mark {
  width: 38px;
  height: 38px;
  flex: none;
  font-size: 15px;
}

.assistant-panel-head > div {
  min-width: 0;
  flex: 1;
}

.assistant-panel-head h2 {
  margin: 0;
  font-family: "Cormorant Garamond", "Songti SC", serif;
  font-size: 21px;
}

.assistant-panel-head p {
  margin: 3px 0 0;
  color: #bdd0cb;
  font-size: 9.5px;
}

.assistant-panel-head p i {
  width: 6px;
  height: 6px;
  display: inline-block;
  margin-right: 5px;
  border-radius: 50%;
  background: #6cd3a5;
}

.assistant-head-action,
.assistant-close {
  border: 0;
  background: transparent;
  color: #d6e4e0;
  cursor: pointer;
}

.assistant-head-action {
  padding: 7px 8px;
  font-size: 10.5px;
}

.assistant-close {
  width: 34px;
  height: 34px;
  display: grid;
  place-items: center;
}

.assistant-thread {
  overflow-y: auto;
  padding: 18px 15px 110px;
  scroll-behavior: smooth;
}

.assistant-welcome {
  padding: 26px 22px;
  border: 1px solid #dce4ee;
  border-radius: 13px;
  background:
    radial-gradient(circle at 92% 5%, rgba(221, 179, 88, 0.18), transparent 30%),
    #fff;
}

.assistant-welcome > span {
  color: #9a6d22;
  font-size: 8.5px;
  font-weight: 750;
  letter-spacing: 0.14em;
}

.assistant-welcome h3 {
  margin: 9px 0 7px;
  font-family: "Cormorant Garamond", "Songti SC", serif;
  font-size: 27px;
}

.assistant-welcome p {
  margin: 0;
  color: #657388;
  font-size: 11.5px;
  line-height: 1.7;
}

.assistant-quick {
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
  margin-top: 17px;
}

.assistant-quick button,
.assistant-actions button,
.assistant-links a {
  min-height: 32px;
  padding: 0 11px;
  border: 1px solid #dfe6ef;
  border-radius: 7px;
  background: #fff;
  color: #46566c;
  cursor: pointer;
  font-size: 10.5px;
  text-decoration: none;
}

.assistant-message {
  margin-bottom: 15px;
}

.assistant-message-meta {
  display: flex;
  align-items: center;
  gap: 7px;
  margin: 0 3px 6px;
  color: #8793a4;
  font-size: 9px;
}

.assistant-message.is-user {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
}

.assistant-user-text {
  max-width: 86%;
  margin: 0;
  padding: 10px 12px;
  border-radius: 12px 3px 12px 12px;
  background: #1b5149;
  color: #fff;
  font-size: 13px;
  line-height: 1.7;
  white-space: pre-wrap;
}

.assistant-result-card {
  padding: 14px;
  border: 1px solid #dfe6ef;
  border-radius: 3px 12px 12px;
  background: #fff;
  box-shadow: 0 4px 14px rgba(29, 48, 69, 0.04);
}

.assistant-result-card.status-awaiting_confirmation {
  border-color: #e5c987;
  background: #fffdfa;
}

.assistant-result-card.status-error,
.assistant-result-card.status-retryable_error,
.assistant-result-card.status-unknown,
.assistant-result-card.status-failed,
.assistant-result-card.status-partial,
.assistant-result-card.status-denied {
  border-color: #efc8ca;
  background: #fffafa;
}

.assistant-result-card > header {
  display: flex;
  align-items: center;
  gap: 8px;
}

.assistant-result-card > header > span {
  padding: 3px 7px;
  border-radius: 999px;
  background: #f2eee2;
  color: #8a6426;
  font-size: 10px;
}

.assistant-result-card > header > strong {
  font-size: 14px;
  line-height: 1.45;
}

.assistant-summary {
  margin: 11px 0 0;
  color: #425168;
  font-size: 13px;
  line-height: 1.82;
  white-space: pre-wrap;
}

.assistant-fields {
  display: grid;
  grid-template-columns: minmax(72px, auto) minmax(0, 1fr);
  gap: 8px 12px;
  margin: 13px 0 0;
  padding: 11px;
  border-radius: 8px;
  background: #f6f8fb;
  font-size: 12px;
}

.assistant-fields dt {
  color: #8290a2;
}

.assistant-fields dd {
  min-width: 0;
  margin: 0;
  color: #334258;
  overflow-wrap: anywhere;
}

.assistant-fields dd span {
  margin: 0 5px;
  color: #9ba6b5;
}

.assistant-items {
  display: flex;
  flex-direction: column;
  gap: 7px;
  margin-top: 12px;
}

.assistant-items > div {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 9px 10px;
  border: 1px solid #e8edf4;
  border-radius: 7px;
}

.assistant-items b {
  font-size: 12.5px;
}

.assistant-items span {
  color: #718096;
  font-size: 11.5px;
}

.assistant-actions,
.assistant-links {
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
  margin-top: 12px;
}

.assistant-links a {
  display: inline-flex;
  align-items: center;
  border-color: #b9cfc9;
  background: #f2f8f6;
  color: #205f54;
}

.assistant-hitl {
  margin-top: 13px;
  padding: 11px;
  border: 1px solid #ead7aa;
  border-radius: 8px;
  background: #fff8e8;
}

.assistant-hitl p {
  margin: 0;
  color: #725524;
  font-size: 12px;
  line-height: 1.6;
}

.assistant-hitl > div {
  display: flex;
  justify-content: flex-end;
  gap: 7px;
  margin-top: 9px;
}

.assistant-hitl button {
  min-height: 32px;
  padding: 0 12px;
  border: 1px solid #d7c79e;
  border-radius: 6px;
  background: #fff;
  color: #6f5422;
  cursor: pointer;
  font-size: 12px;
}

.assistant-hitl button.primary {
  border-color: #18554b;
  background: #18554b;
  color: #fff;
}

.assistant-thinking {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 5px;
  margin: 8px 3px 16px;
  color: #6f7e91;
}

.assistant-thinking > span {
  display: flex;
  gap: 4px;
}

.assistant-thinking i {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: #d2a447;
  animation: assistant-pulse 1s ease-in-out infinite alternate;
}

.assistant-thinking i:nth-child(2) {
  animation-delay: 150ms;
}

.assistant-thinking i:nth-child(3) {
  animation-delay: 300ms;
}

.assistant-thinking p {
  margin: 0;
  font-size: 12px;
}

.assistant-thinking small {
  color: #9aa5b4;
  font-size: 9px;
}

@keyframes assistant-pulse {
  to {
    opacity: 0.3;
    transform: translateY(-2px);
  }
}

.assistant-error {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  margin-top: 9px;
  padding: 10px;
  border: 1px solid #efc9cc;
  border-radius: 8px;
  background: #fff3f4;
  color: #a43f49;
  font-size: 12px;
  line-height: 1.55;
}

.assistant-error span {
  flex: 1;
}

.assistant-error button {
  border: 0;
  background: transparent;
  color: #a43f49;
  cursor: pointer;
  font-size: 10px;
}

.assistant-compose {
  position: absolute;
  right: 0;
  bottom: 0;
  left: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr) 38px;
  gap: 7px;
  padding: 11px 13px 22px;
  border-top: 1px solid #e1e7ef;
  background: rgba(255, 255, 255, 0.96);
  backdrop-filter: blur(16px);
}

.assistant-compose {
  position: relative;
}

.assistant-compose textarea {
  min-height: 48px;
  max-height: 120px;
  resize: vertical;
  padding: 10px 11px;
  border: 1px solid #d8e0e9;
  border-radius: 9px;
  background: #f6f8fb;
  color: #243247;
  font: inherit;
  font-size: 13px;
  line-height: 1.55;
}

.assistant-compose > button {
  align-self: end;
  width: 38px;
  height: 38px;
  display: grid;
  place-items: center;
  border: 0;
  border-radius: 9px;
  background: #18554b;
  color: #fff;
  cursor: pointer;
}

.assistant-compose > button:disabled {
  opacity: 0.45;
}

.assistant-compose > small {
  grid-column: 1 / -1;
  color: #9aa5b4;
  font-size: 8.5px;
}

.assistant-panel-enter-active,
.assistant-panel-leave-active {
  transition: opacity 160ms ease;
}

.assistant-panel-enter-active .assistant-panel,
.assistant-panel-leave-active .assistant-panel {
  transition: transform 180ms ease, opacity 160ms ease;
}

.assistant-panel-enter-from,
.assistant-panel-leave-to {
  opacity: 0;
}

.assistant-panel-enter-from .assistant-panel,
.assistant-panel-leave-to .assistant-panel {
  opacity: 0;
  transform: translateY(16px) scale(0.98);
}

@media (max-width: 767px) {
  .assistant-launcher {
    right: 16px;
    bottom: calc(76px + env(safe-area-inset-bottom));
    min-width: 54px;
    width: 54px;
    height: 54px;
    padding: 0;
    justify-content: center;
  }

  .assistant-launcher-copy {
    display: none;
  }

  .assistant-panel-layer {
    padding: 0;
    background: #f5f7fa;
  }

  .assistant-panel {
    width: 100%;
    height: 100%;
    border: 0;
    border-radius: 0;
  }

  .assistant-panel-head {
    min-height: calc(68px + env(safe-area-inset-top));
    padding: calc(env(safe-area-inset-top) + 11px) 13px 10px;
  }

  .assistant-thread {
    padding: 15px 12px 95px;
  }

  .assistant-welcome {
    padding: 22px 18px;
  }

  .assistant-welcome h3 {
    font-size: 25px;
  }

  .assistant-compose {
    position: sticky;
    z-index: 3;
    padding: 9px 12px calc(10px + env(safe-area-inset-bottom));
  }

  .assistant-compose textarea {
    min-height: 46px;
    font-size: 14px;
  }

  .assistant-user-text,
  .assistant-summary {
    font-size: 13px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .assistant-thinking i,
  .assistant-panel-enter-active,
  .assistant-panel-leave-active,
  .assistant-panel-enter-active .assistant-panel,
  .assistant-panel-leave-active .assistant-panel {
    animation: none;
    transition: none;
  }
}
</style>
