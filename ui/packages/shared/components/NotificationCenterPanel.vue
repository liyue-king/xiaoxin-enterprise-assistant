<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import AppIcon from './AppIcon.vue';
import StateBlock from './StateBlock.vue';
import StatusPill from './StatusPill.vue';
import { dateTime } from '../format.js';
import { useFollowPlansNotifications } from '../useFollowPlansNotifications.js';

defineProps({
  mobile: { type: Boolean, default: false },
});
const emit = defineEmits(['navigate']);

const {
  notifications,
  notificationLoading,
  notificationError,
  notificationFilters,
  collaboration,
  collaborationLoading,
  collaborationError,
  unreadCount,
  loadNotifications,
  markNotificationRead,
  markAllNotificationsRead,
  loadCollaborationInbox,
} = useFollowPlansNotifications();

const view = ref('notifications');
const selectedNotification = ref(null);
const actionError = ref('');
const collaborationGroup = ref('toApprove');

const notificationTypes = [
  { key: '', label: '全部' },
  { key: 'approval', label: '审批' },
  { key: 'followup_reminder', label: '跟进提醒' },
  { key: 'finance', label: '财务' },
  { key: 'task', label: '任务' },
  { key: 'handoff', label: '交接' },
  { key: 'system', label: '系统' },
];
const collaborationGroups = [
  { key: 'toApprove', label: '待我审批' },
  { key: 'mentioned', label: '提到我' },
  { key: 'mine', label: '我发起' },
  { key: 'cc', label: '抄送我' },
];

const visibleNotifications = computed(() => (
  notificationFilters.unreadOnly
    ? notifications.items.filter((item) => item.unread)
    : notifications.items
));
const activeCollaborationItems = computed(() => (
  collaboration.groups[collaborationGroup.value] || []
));
const collaborationSource = computed(() => (
  collaboration.sourceStatus?.[collaborationGroup.value] || { available: true }
));

function typeLabel(type) {
  return ({
    approval: '审批',
    followup_reminder: '跟进提醒',
    finance: '财务',
    task: '任务',
    handoff: '交接',
    system: '系统',
  }[type] || type || '通知');
}

function externalState(item) {
  const state = item?.externalDelivery?.state;
  return ({
    NOT_QUEUED: '未进入外部渠道',
    PENDING: '企微待发送',
    SENT: '企微已发送',
    FAILED: '企微发送失败',
    UNKNOWN: '外部送达未知',
  }[state] || state || '外部送达未知');
}

function switchType(type) {
  notificationFilters.type = type;
  void loadNotifications({ type });
}

function setUnreadOnly(value) {
  notificationFilters.unreadOnly = value;
  void loadNotifications({ unreadOnly: value });
}

function switchView(next) {
  view.value = next;
  if (next === 'collaboration') void loadCollaborationInbox();
}

function safeInternalLink(link) {
  return typeof link === 'string'
    && link.startsWith('/')
    && !link.startsWith('//');
}

async function openNotification(item, markRead = false) {
  actionError.value = '';
  selectedNotification.value = item;
  if (markRead && item.unread) {
    try {
      const result = await markNotificationRead(item);
      selectedNotification.value = result?.notification || { ...item, unread: false };
    } catch (error) {
      actionError.value = error?.message || '通知已读状态保存失败';
    }
  }
}

async function readOne(item) {
  actionError.value = '';
  try {
    await markNotificationRead(item);
  } catch (error) {
    actionError.value = error?.message || '通知已读状态保存失败';
  }
}

async function openBusinessLink(item) {
  actionError.value = '';
  if (!item) return;
  try {
    if (item.unread) await markNotificationRead(item);
  } catch (error) {
    actionError.value = error?.message || '通知已读状态保存失败';
    return;
  }
  if (!safeInternalLink(item.deepLink)) {
    actionError.value = '该通知没有可安全打开的业务链接';
    return;
  }
  emit('navigate', item.deepLink);
  window.location.assign(item.deepLink);
}

async function readAll() {
  actionError.value = '';
  try {
    await markAllNotificationsRead(notificationFilters.type);
  } catch (error) {
    actionError.value = error?.message || '全部已读失败';
  }
}

function openCollaborationItem(item) {
  if (!safeInternalLink(item.deepLink)) {
    actionError.value = '该协作事项没有可安全打开的业务链接';
    return;
  }
  emit('navigate', item.deepLink);
  window.location.assign(item.deepLink);
}

function refreshFromWorkspace() {
  void loadNotifications();
  void loadCollaborationInbox();
}

onMounted(() => {
  window.addEventListener('workspace:refresh', refreshFromWorkspace);
  refreshFromWorkspace();
});
onBeforeUnmount(() => {
  window.removeEventListener('workspace:refresh', refreshFromWorkspace);
});
</script>

<template>
  <section class="notification-center" :class="{ 'is-mobile': mobile }" aria-label="通知与协作">
    <header class="notification-head">
      <div>
        <p>消息与协作</p>
        <h2>通知中心</h2>
        <span>站内已读状态按当前用户保存，企微送达状态单独记录。</span>
      </div>
      <div class="notification-head-actions">
        <button class="button secondary" type="button" @click="view === 'notifications' ? loadNotifications() : loadCollaborationInbox()">
          <AppIcon name="refresh" :size="16" /> 刷新
        </button>
        <button
          v-if="view === 'notifications'"
          class="button primary"
          type="button"
          :disabled="!unreadCount"
          @click="readAll"
        >
          全部标为已读
        </button>
      </div>
    </header>

    <nav class="notification-tabs" aria-label="消息类型">
      <button type="button" :class="{ active: view === 'notifications' }" @click="switchView('notifications')">
        通知
        <span v-if="unreadCount">{{ unreadCount }}</span>
      </button>
      <button type="button" :class="{ active: view === 'collaboration' }" @click="switchView('collaboration')">
        协作事项
        <span>{{ collaboration.counts.toApprove + collaboration.counts.mine }}</span>
      </button>
    </nav>

    <template v-if="view === 'notifications'">
      <div class="notification-filters">
        <div class="type-tabs" role="tablist" aria-label="通知类型">
          <button
            v-for="type in notificationTypes"
            :key="type.key"
            type="button"
            :class="{ active: notificationFilters.type === type.key }"
            @click="switchType(type.key)"
          >
            {{ type.label }}
          </button>
        </div>
        <label class="unread-toggle">
          <input
            type="checkbox"
            :checked="notificationFilters.unreadOnly"
            @change="setUnreadOnly($event.target.checked)"
          />
          只看未读
        </label>
      </div>

      <StateBlock
        v-if="notificationError && !visibleNotifications.length"
        tone="error"
        title="通知读取失败"
        :description="notificationError"
        action-label="重试"
        @action="loadNotifications()"
      />
      <StateBlock
        v-else-if="notificationLoading && !visibleNotifications.length"
        tone="loading"
        title="正在读取通知"
      />
      <StateBlock
        v-else-if="!visibleNotifications.length"
        title="当前没有通知"
        description="审批、跟进、任务与财务消息会在这里显示。"
      />
      <div v-else class="notification-list">
        <article
          v-for="item in visibleNotifications"
          :key="item.id"
          class="notification-row"
          :class="{ unread: item.unread }"
        >
          <button class="notification-state" type="button" :aria-label="item.unread ? '标为已读' : '已读'" @click="readOne(item)">
            <span :class="{ dot: item.unread }" />
          </button>
          <button class="notification-main" type="button" @click="openNotification(item, false)">
            <strong>{{ item.title }}</strong>
            <p>{{ item.summary || '未填写通知摘要' }}</p>
            <small>{{ typeLabel(item.type) }} · {{ item.sourceType }} · {{ dateTime(item.createdAt) }}</small>
          </button>
          <div class="notification-row-side">
            <StatusPill :tone="item.unread ? 'warning' : 'neutral'">
              {{ item.unread ? '未读' : '已读' }}
            </StatusPill>
            <button class="text-button" type="button" @click="openNotification(item, true)">详情</button>
          </div>
        </article>
      </div>
      <div v-if="notificationError && visibleNotifications.length" class="inline-warning">
        <AppIcon name="alert" :size="16" /> {{ notificationError }}
      </div>
    </template>

    <template v-else>
      <div class="collaboration-tabs">
        <button
          v-for="group in collaborationGroups"
          :key="group.key"
          type="button"
          :class="{ active: collaborationGroup === group.key }"
          @click="collaborationGroup = group.key"
        >
          {{ group.label }}
          <span>{{ collaboration.counts[group.key] || 0 }}</span>
        </button>
      </div>
      <StateBlock
        v-if="collaborationError"
        tone="error"
        title="协作事项读取失败"
        :description="collaborationError"
        action-label="重试"
        @action="loadCollaborationInbox()"
      />
      <StateBlock
        v-else-if="collaborationLoading && !activeCollaborationItems.length"
        tone="loading"
        title="正在读取协作事项"
      />
      <StateBlock
        v-else-if="collaborationSource.available === false"
        title="该类协作事项暂未接入数据源"
        :description="`${collaborationSource.code || 'SOURCE_NOT_AVAILABLE'}，不拿任务数或其他列表替代。`"
      />
      <StateBlock
        v-else-if="!activeCollaborationItems.length"
        title="当前没有事项"
        description="新的变更确认或阶段交接会显示在这里。"
      />
      <div v-else class="collaboration-list">
        <article v-for="item in activeCollaborationItems" :key="item.id" class="collaboration-row">
          <div>
            <span>{{ item.sourceType }}</span>
            <h3>{{ item.title }}</h3>
            <p>{{ item.summary }}</p>
            <small>{{ item.status }} · {{ dateTime(item.updatedAt) }}</small>
          </div>
          <button class="button secondary" type="button" @click="openCollaborationItem(item)">
            打开办理 <AppIcon name="chevron-right" :size="15" />
          </button>
        </article>
      </div>
    </template>

    <div
      v-if="selectedNotification"
      class="panel-overlay"
      role="presentation"
      @click.self="selectedNotification = null"
    >
      <section class="panel-dialog" role="dialog" aria-modal="true" aria-labelledby="notification-detail-title">
        <header>
          <div>
            <span>{{ typeLabel(selectedNotification.type) }}</span>
            <h2 id="notification-detail-title">{{ selectedNotification.title }}</h2>
          </div>
          <button type="button" aria-label="关闭" @click="selectedNotification = null"><AppIcon name="close" /></button>
        </header>
        <div class="notification-detail">
          <p>{{ selectedNotification.summary || '未填写通知摘要' }}</p>
          <dl>
            <div><dt>站内状态</dt><dd>{{ selectedNotification.unread ? '未读' : '已读' }}</dd></div>
            <div><dt>外部投递</dt><dd>{{ externalState(selectedNotification) }}</dd></div>
            <div><dt>来源</dt><dd>{{ selectedNotification.sourceType }}</dd></div>
            <div><dt>生成时间</dt><dd>{{ dateTime(selectedNotification.createdAt) }}</dd></div>
          </dl>
          <p class="external-note">站内已读不代表企业微信已送达；外部状态只采用发送回执。</p>
          <p v-if="actionError" class="form-error">{{ actionError }}</p>
        </div>
        <footer>
          <button
            v-if="selectedNotification.unread"
            class="button secondary"
            type="button"
            @click="openNotification(selectedNotification, true)"
          >
            标为已读
          </button>
          <button class="button primary" type="button" @click="openBusinessLink(selectedNotification)">
            打开业务记录
          </button>
        </footer>
      </section>
    </div>
  </section>
</template>

<style scoped>
.notification-center {
  border: 1px solid #dfe7df;
  border-radius: 18px;
  background: #fff;
  box-shadow: 0 12px 32px rgba(24, 57, 43, .06);
  overflow: hidden;
}
.notification-head {
  display: flex;
  justify-content: space-between;
  gap: 24px;
  padding: 22px 24px 18px;
  border-bottom: 1px solid #e8ede9;
}
.notification-head p {
  margin: 0 0 5px;
  color: #a4772f;
  font-size: 11px;
  font-weight: 750;
  letter-spacing: .12em;
  text-transform: uppercase;
}
.notification-head h2 {
  margin: 0;
  color: #17372b;
  font-size: 22px;
}
.notification-head span {
  display: block;
  margin-top: 6px;
  color: #66756d;
  font-size: 13px;
}
.notification-head-actions {
  display: flex;
  gap: 8px;
  align-items: flex-start;
}
.notification-tabs {
  display: flex;
  gap: 6px;
  border-bottom: 1px solid #e7ece8;
  padding: 12px 24px;
  background: #f6f9f6;
}
.notification-tabs button {
  border: 0;
  border-radius: 9px;
  background: transparent;
  padding: 8px 14px;
  color: #5b6c62;
  font: inherit;
  font-weight: 700;
}
.notification-tabs button.active {
  background: #fff;
  color: #126446;
  box-shadow: 0 3px 12px rgba(19, 71, 52, .09);
}
.notification-tabs span,
.type-tabs span,
.collaboration-tabs span {
  margin-left: 5px;
  color: #a87728;
  font-size: 11px;
}
.notification-filters {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 14px 24px;
  border-bottom: 1px solid #edf0ed;
}
.type-tabs {
  display: flex;
  gap: 3px;
  flex-wrap: wrap;
}
.type-tabs button {
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  padding: 6px 10px;
  color: #66746c;
}
.type-tabs button.active {
  border-color: #c8d8cf;
  background: #eef6f1;
  color: #126446;
  font-weight: 700;
}
.unread-toggle {
  display: flex;
  align-items: center;
  gap: 7px;
  white-space: nowrap;
  color: #58685f;
  font-size: 12px;
}
.notification-list {
  padding: 0 24px;
}
.notification-row {
  display: grid;
  grid-template-columns: 24px minmax(0, 1fr) auto;
  align-items: center;
  gap: 12px;
  border-bottom: 1px solid #edf0ed;
  padding: 15px 0;
  background: #fff;
}
.notification-row.unread {
  background: linear-gradient(90deg, #fbfdfb, #fff);
}
.notification-state {
  width: 24px;
  height: 24px;
  border: 0;
  border-radius: 50%;
  background: transparent;
}
.notification-state span {
  display: block;
  width: 8px;
  height: 8px;
  margin: auto;
  border-radius: 50%;
  background: #cad4ce;
}
.notification-state span.dot {
  background: #c18a2c;
  box-shadow: 0 0 0 5px #fff6e2;
}
.notification-main {
  border: 0;
  background: transparent;
  text-align: left;
  padding: 0;
}
.notification-main strong {
  color: #20352b;
  font-size: 14px;
}
.notification-main p {
  margin: 4px 0;
  color: #637168;
  font-size: 13px;
}
.notification-main small {
  color: #8a958f;
}
.notification-row-side {
  display: flex;
  align-items: center;
  gap: 14px;
}
.text-button {
  border: 0;
  background: transparent;
  padding: 0;
  color: #176e50;
  font-weight: 650;
  cursor: pointer;
}
.inline-warning {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0 24px 18px;
  border-radius: 10px;
  background: #fff7e8;
  padding: 10px 12px;
  color: #825a16;
  font-size: 12px;
}
.collaboration-tabs {
  display: flex;
  gap: 4px;
  padding: 14px 24px;
  border-bottom: 1px solid #edf0ed;
}
.collaboration-tabs button {
  border: 0;
  border-radius: 8px;
  background: transparent;
  padding: 8px 12px;
  color: #5e6d64;
}
.collaboration-tabs button.active {
  background: #eef6f1;
  color: #126446;
  font-weight: 700;
}
.collaboration-list {
  padding: 0 24px;
}
.collaboration-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 18px;
  border-bottom: 1px solid #edf0ed;
  padding: 15px 0;
}
.collaboration-row span {
  color: #9a712c;
  font-size: 10px;
  font-weight: 750;
  letter-spacing: .1em;
  text-transform: uppercase;
}
.collaboration-row h3 {
  margin: 4px 0;
  color: #24372e;
  font-size: 14px;
}
.collaboration-row p {
  margin: 0 0 4px;
  color: #627067;
  font-size: 13px;
}
.collaboration-row small {
  color: #8c9691;
}
.panel-overlay {
  position: fixed;
  inset: 0;
  z-index: 80;
  display: grid;
  place-items: center;
  padding: 24px;
  background: rgba(9, 30, 22, .46);
  backdrop-filter: blur(7px);
}
.panel-dialog {
  width: min(700px, 100%);
  max-height: calc(100vh - 48px);
  overflow: auto;
  border-radius: 20px;
  background: #fffdf8;
  box-shadow: 0 30px 80px rgba(10, 32, 23, .28);
}
.panel-dialog > header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 20px;
  padding: 24px 26px 18px;
  border-bottom: 1px solid #e6e9e4;
}
.panel-dialog > header span {
  color: #9b722f;
  font-size: 11px;
  font-weight: 750;
  letter-spacing: .12em;
  text-transform: uppercase;
}
.panel-dialog > header h2 {
  margin: 5px 0 0;
  color: #17382c;
  font-size: 21px;
}
.panel-dialog > header button {
  display: grid;
  place-items: center;
  border: 1px solid #dce3dd;
  border-radius: 10px;
  background: #fff;
  padding: 8px;
  color: #506259;
}
.notification-detail {
  padding: 22px 26px 8px;
}
.notification-detail > p {
  color: #4e6056;
  font-size: 14px;
}
.notification-detail dl {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
  margin: 18px 0;
}
.notification-detail dl div {
  border-radius: 10px;
  background: #f4f7f4;
  padding: 11px 13px;
}
.notification-detail dt {
  color: #87928d;
  font-size: 11px;
}
.notification-detail dd {
  margin: 5px 0 0;
  color: #263a30;
  font-weight: 650;
}
.external-note {
  border-left: 3px solid #b68a44;
  background: #fff8e9;
  padding: 10px 13px;
  font-size: 12px;
}
.form-error {
  color: #b13e35;
  font-size: 12px;
}
.panel-dialog > footer {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  padding: 18px 26px 24px;
}
.is-mobile {
  border: 0;
  border-radius: 0;
  box-shadow: none;
}
.is-mobile .notification-head {
  display: block;
  padding: 18px;
}
.is-mobile .notification-head-actions {
  margin-top: 14px;
  flex-wrap: wrap;
}
.is-mobile .notification-tabs,
.is-mobile .type-tabs,
.is-mobile .collaboration-tabs {
  overflow-x: auto;
  white-space: nowrap;
}
.is-mobile .notification-tabs,
.is-mobile .collaboration-tabs {
  padding: 10px 18px;
}
.is-mobile .notification-filters {
  display: block;
  padding: 12px 18px;
}
.is-mobile .unread-toggle {
  margin-top: 10px;
}
.is-mobile .notification-list,
.is-mobile .collaboration-list {
  padding: 0 18px;
}
.is-mobile .notification-row {
  grid-template-columns: 20px minmax(0, 1fr);
  gap: 10px;
}
.is-mobile .notification-row-side {
  grid-column: 2;
  justify-content: space-between;
}
.is-mobile .collaboration-row {
  display: block;
}
.is-mobile .collaboration-row .button {
  margin-top: 12px;
  width: 100%;
}
.is-mobile .panel-overlay {
  padding: 0;
}
.is-mobile .panel-dialog {
  width: 100%;
  height: 100%;
  max-height: none;
  border-radius: 0;
}
.is-mobile .notification-detail dl {
  grid-template-columns: 1fr;
}
.is-mobile .panel-dialog > footer {
  position: sticky;
  bottom: 0;
  background: #fffdf8;
  box-shadow: 0 -8px 20px rgba(28, 60, 44, .06);
}
@media (max-width: 680px) {
  .notification-head {
    display: block;
    padding: 18px;
  }
  .notification-head-actions {
    margin-top: 14px;
  }
  .notification-tabs,
  .type-tabs,
  .collaboration-tabs {
    overflow-x: auto;
    white-space: nowrap;
  }
  .notification-filters {
    display: block;
    padding: 12px 18px;
  }
  .unread-toggle {
    margin-top: 10px;
  }
  .notification-list,
  .collaboration-list {
    padding: 0 18px;
  }
  .notification-row {
    grid-template-columns: 20px minmax(0, 1fr);
  }
  .notification-row-side {
    grid-column: 2;
    justify-content: space-between;
  }
  .collaboration-row {
    display: block;
  }
  .notification-detail dl {
    grid-template-columns: 1fr;
  }
}
</style>
