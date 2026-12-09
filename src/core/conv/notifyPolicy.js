/**
 * Xiaoxin · 自动通知策略（V3.1 §7.5 / E01 / E02 / D10）
 *
 * 自动通知由「已发布策略」驱动（非每次15分钟确认）。无有效策略时不默默外发。
 * 策略含：启用、每日汇总时点、免打扰时段、去重键、停止条件；版本化发布。
 * 每条通知去重键 = 对象 + 期限版本 + 事件类型 + 接收人 + 应发时段；已发不重发。
 *
 * 存储：data/notify_policy.json（发布版本） + 去重表 data/notify_sent.json。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(__dirname, '..', '..', 'data');
const TEST = Boolean(process.env.NODE_TEST_CONTEXT);
const POLICY_PATH = TEST ? join(DATA_DIR, `policy.test.${process.pid}.json`) : join(DATA_DIR, 'notify_policy.json');
const SENT_PATH = TEST ? join(DATA_DIR, `sent.test.${process.pid}.json`) : join(DATA_DIR, 'notify_sent.json');

let policy = { version: 0, enabled: false, summaryTime: '09:00', quietStart: '22:00', quietEnd: '08:00', batchDaily: true };
let sent = {};
let loaded = false;
function load() {
  if (loaded) return;
  try {
    if (existsSync(POLICY_PATH)) policy = { ...policy, ...JSON.parse(readFileSync(POLICY_PATH, 'utf8')) };
    if (existsSync(SENT_PATH)) sent = JSON.parse(readFileSync(SENT_PATH, 'utf8'));
  } catch {
    /* ignore */
  }
  loaded = true;
}
function persist() {
  try {
    if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(POLICY_PATH, JSON.stringify(policy, null, 2), 'utf8');
    writeFileSync(SENT_PATH, JSON.stringify(sent, null, 2), 'utf8');
  } catch {
    /* ignore */
  }
}

/** 管理员发布通知策略（版本自增） */
export function publishPolicy(patch, actor) {
  load();
  policy = {
    ...policy,
    ...patch,
    version: (policy.version || 0) + 1,
    publishedBy: actor || 'admin',
    publishedAt: new Date().toISOString(),
  };
  persist();
  return { ok: true, policy, message: `✅ 已发布通知策略 v${policy.version}（${policy.enabled ? '启用' : '停用'}，汇总 ${policy.summaryTime}，免打扰 ${policy.quietStart}-${policy.quietEnd}）` };
}

export function getPolicy() {
  load();
  return { ...policy };
}

/** 是否允许自动外发（无有效策略 → 不允许，§7.5） */
export function canAutoSend() {
  load();
  return Boolean(policy.enabled);
}

/** 免打扰：给定上海时间是否在静默时段（跨午夜） */
export function inQuietHours(date = new Date()) {
  load();
  const hm = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false }).format(date);
  const qs = policy.quietStart, qe = policy.quietEnd;
  if (!qs || !qe) return false;
  if (qs <= qe) return hm >= qs && hm < qe;
  return hm >= qs || hm < qe; // 跨午夜
}

/** 去重键 + 是否已发送 */
export function dedupeKey({ objectId, deadlineVersion = 'v1', eventType, recipient, window = '' }) {
  return `${objectId}|${deadlineVersion}|${eventType}|${recipient}|${window}`;
}
export function alreadySent(key) {
  load();
  return Boolean(sent[key]);
}
export function markSent(key, meta) {
  load();
  sent[key] = { at: new Date().toISOString(), ...(meta || {}) };
  persist();
}

/** 策略变更/延期/改派 → 清除旧计划（按前缀） */
export function clearPlans(prefix) {
  load();
  let n = 0;
  for (const k of Object.keys(sent)) {
    if (!prefix || k.startsWith(prefix)) { delete sent[k]; n++; }
  }
  persist();
  return n;
}

export function __resetNotifyForTest() {
  policy = { version: 0, enabled: false, summaryTime: '09:00', quietStart: '22:00', quietEnd: '08:00', batchDaily: true };
  sent = {};
  loaded = true;
  try {
    if (existsSync(POLICY_PATH)) writeFileSync(POLICY_PATH, '{}', 'utf8');
    if (existsSync(SENT_PATH)) writeFileSync(SENT_PATH, '{}', 'utf8');
  } catch {
    /* ignore */
  }
}
