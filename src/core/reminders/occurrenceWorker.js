/**
 * 规则型提醒投递 worker。
 *
 * 业务状态与企微送达状态分离。先原子领取再发送；确定性失败有限重试，
 * 超时等未知结果标记 UNKNOWN，不自动重复打扰。
 */
import { config } from '../../config.js';
import { createLogger } from '../../logger.js';
import { executeCapability } from '../capabilities/index.js';
import {
  cancelOccurrence,
  claimDueOccurrences,
  getOccurrenceById,
  isReminderRuleEnabled,
  markOccurrenceDelivery,
} from './occurrence.js';
import {
  isCurrentLostOpportunity,
  scanOpportunityReminders,
} from './opportunityScanner.js';

const log = createLogger(config.app.logLevel);

function formatShanghai(value) {
  const time = Date.parse(String(value || ''));
  if (!Number.isFinite(time)) return String(value || '-');
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(time));
}

export function occurrenceReminderText(occurrence) {
  const reason = occurrence?.reason && typeof occurrence.reason === 'object'
    ? occurrence.reason
    : {};
  const lines = [
    '⏰ 商机跟进提醒',
    `${reason.customer || '客户未关联'} / ${reason.opportunityName || occurrence.entityId}`,
    reason.stageName ? `阶段：${reason.stageName}` : '',
    reason.stageProjectionUncertain
      ? '阶段说明：Twenty 仅记录为 CUSTOMER，本地缺少明确阶段历史，请人工核对。'
      : '',
    `规则：超过 ${reason.thresholdDays || '-'} 天没有新的有效跟进`,
    `系统最后有效互动：${formatShanghai(reason.lastEvidenceAt)}`,
    reason.lastEvidenceSummary ? `证据：${reason.lastEvidenceSummary}` : '',
    reason.evidenceStatus === 'COMPANY_PROXY'
      ? '说明：当前只有客户级互动证据，不能证明这条商机本身已跟进。'
      : (reason.evidenceStatus === 'NO_CONTACT'
        ? '说明：系统尚未登记这条商机的有效互动。'
        : ''),
    '请补记本次跟进、改期，或标记这条提醒不准确。',
  ];
  return lines.filter(Boolean).join('\n');
}

function unknownDelivery(error) {
  const text = String(error?.message || error || '');
  return /timeout|timed out|ETIMEDOUT|ECONNRESET|unknown/i.test(text);
}

function explicitWeComFailure(error) {
  const candidate = error?.errcode
    ?? error?.errCode
    ?? error?.response?.errcode
    ?? error?.response?.errCode;
  const code = Number(candidate);
  return Number.isFinite(code) && code !== 0;
}

export async function deliverDueOccurrenceBatch({
  client,
  limit = 20,
  now = new Date(),
  verifyRecipient = null,
} = {}) {
  if (!client || typeof client.sendMessage !== 'function') {
    throw Object.assign(new Error('缺少企微发送客户端'), { code: 'MISSING_CLIENT' });
  }
  const claimed = claimDueOccurrences({ limit, now });
  const summary = {
    claimed: claimed.length,
    sent: 0,
    skipped: 0,
    failed: 0,
    unknown: 0,
  };
  for (const occurrence of claimed) {
    let providerAccepted = false;
    let sendStarted = false;
    try {
      const current = getOccurrenceById(occurrence.id);
      if (!current || !['OPEN', 'SNOOZED'].includes(current.status)) {
        markOccurrenceDelivery({
          occurrenceId: occurrence.id,
          deliveryStatus: 'SKIPPED',
          error: 'BUSINESS_STATE_CLOSED_BEFORE_SEND',
          claimToken: occurrence.claimToken,
        });
        summary.skipped += 1;
        continue;
      }
      if (!isReminderRuleEnabled(current.ruleId)) {
        cancelOccurrence({
          occurrenceId: occurrence.id,
          claimToken: occurrence.claimToken,
          reason: { code: 'RULE_DISABLED' },
          cancelledBy: 'system:occurrence-worker',
        });
        summary.skipped += 1;
        continue;
      }
      if (typeof verifyRecipient === 'function') {
        const allowed = await verifyRecipient(current);
        if (!allowed) {
          cancelOccurrence({
            occurrenceId: occurrence.id,
            claimToken: occurrence.claimToken,
            reason: { code: 'RECIPIENT_NO_LONGER_AUTHORIZED' },
            cancelledBy: 'system:occurrence-worker',
          });
          summary.skipped += 1;
          continue;
        }
      }
      sendStarted = true;
      await client.sendMessage(occurrence.ownerUserId, {
        msgtype: 'markdown',
        markdown: { content: occurrenceReminderText(occurrence) },
      });
      providerAccepted = true;
      markOccurrenceDelivery({
        occurrenceId: occurrence.id,
        deliveryStatus: 'SENT',
        deliveryRef: `wecom:${occurrence.ownerUserId}`,
        claimToken: occurrence.claimToken,
      });
      summary.sent += 1;
    } catch (error) {
      if (providerAccepted) {
        try {
          markOccurrenceDelivery({
            occurrenceId: occurrence.id,
            deliveryStatus: 'UNKNOWN',
            error: `POST_SEND_STATE_FAILED: ${String(error?.message || error)}`,
            claimToken: occurrence.claimToken,
          });
        } catch (markError) {
          log.error(
            '[规则提醒] 企微已接收但发送状态无法落库：'
            + String(markError?.message || markError),
          );
        }
        summary.unknown += 1;
        continue;
      }
      const unknown = unknownDelivery(error)
        || (sendStarted && !explicitWeComFailure(error));
      const retryAt = unknown
        ? null
        : new Date(
          new Date(now).getTime()
            + Math.min(6 * 60 * 60_000, 5 * 60_000 * (2 ** Math.max(0, occurrence.deliveryAttempts - 1))),
        ).toISOString();
      markOccurrenceDelivery({
        occurrenceId: occurrence.id,
        deliveryStatus: unknown ? 'UNKNOWN' : 'FAILED',
        error: String(error?.message || error),
        claimToken: occurrence.claimToken,
        nextAttemptAt: retryAt,
      });
      if (unknown) summary.unknown += 1;
      else summary.failed += 1;
    }
  }
  return summary;
}

export function startOccurrenceReminderWorker(client, {
  scanActor = null,
  deliveryIntervalMs = 60_000,
  scanIntervalMs = 6 * 60 * 60_000,
  limit = 20,
} = {}) {
  let stopped = false;
  let delivering = false;
  let scanning = false;
  let deliveryTimer = null;
  let scanTimer = null;
  let firstDelivery = null;
  let firstScan = null;

  const verifyRecipient = async (occurrence) => {
    if (occurrence.entityType !== 'opportunity') return true;
    if (!scanActor) {
      throw Object.assign(new Error('缺少商机负责人复核身份'), {
        code: 'MISSING_RECIPIENT_VERIFIER',
      });
    }
    const response = await executeCapability('CAP-030', scanActor, {
      id: occurrence.entityId,
    });
    if (!response?.ok) {
      throw Object.assign(new Error(response?.message || '商机读取失败'), {
        code: response?.code || 'RECIPIENT_CHECK_FAILED',
      });
    }
    const opportunity = response.result?.opportunity || {};
    const stage = String(opportunity.stage || '').toUpperCase();
    if (
      ['SIGNED', 'DONE', 'CLOSED', 'LOST', 'CANCELLED'].includes(stage)
      || isCurrentLostOpportunity(occurrence.entityId)
    ) {
      return false;
    }
    const currentOwner = String(opportunity.ownerUserid || '');
    return Boolean(currentOwner) && currentOwner === String(occurrence.ownerUserId || '');
  };

  const deliver = async () => {
    if (stopped || delivering) return;
    delivering = true;
    try {
      const summary = await deliverDueOccurrenceBatch({
        client,
        limit,
        verifyRecipient,
      });
      if (summary.claimed) {
        log.info(
          `[规则提醒] 领取 ${summary.claimed}，发送 ${summary.sent}，`
          + `跳过 ${summary.skipped}，失败 ${summary.failed}，未知 ${summary.unknown}`,
        );
      }
    } catch (error) {
      log.warn('[规则提醒] 投递扫描失败：' + String(error?.message || error));
    } finally {
      delivering = false;
    }
  };

  const scan = async () => {
    if (stopped || scanning || !scanActor) return;
    scanning = true;
    try {
      const result = await scanOpportunityReminders({ actor: scanActor });
      if (result.created || result.errors.length) {
        log.info(
          `[商机提醒] 扫描 ${result.scanned}，新建 ${result.created}，`
          + `跳过 ${result.skipped}，错误 ${result.errors.length}`
          + (result.truncated ? '，已达200条扫描上限，需分页' : ''),
        );
      }
    } catch (error) {
      log.warn('[商机提醒] 规则扫描失败：' + String(error?.message || error));
    } finally {
      scanning = false;
    }
  };

  firstDelivery = setTimeout(deliver, 3000);
  deliveryTimer = setInterval(deliver, Math.max(30_000, Number(deliveryIntervalMs) || 60_000));
  if (scanActor) {
    firstScan = setTimeout(scan, 15_000);
    scanTimer = setInterval(
      scan,
      Math.max(10 * 60_000, Number(scanIntervalMs) || 6 * 60 * 60_000),
    );
  }
  for (const timer of [firstDelivery, deliveryTimer, firstScan, scanTimer]) {
    if (timer && typeof timer.unref === 'function') timer.unref();
  }
  log.info(
    `规则提醒 worker 已启动（投递 ${Math.round(Math.max(30_000, deliveryIntervalMs) / 1000)}s`
    + `，商机扫描 ${scanActor ? Math.round(Math.max(10 * 60_000, scanIntervalMs) / 60_000) + 'min' : '未配置扫描身份'}）`,
  );

  return () => {
    stopped = true;
    for (const timer of [firstDelivery, deliveryTimer, firstScan, scanTimer]) {
      if (firstDelivery === timer) {
        if (firstDelivery) clearTimeout(firstDelivery);
      } else if (deliveryTimer === timer) {
        if (deliveryTimer) clearInterval(deliveryTimer);
      } else if (firstScan === timer) {
        if (firstScan) clearTimeout(firstScan);
      } else if (scanTimer) {
        clearInterval(scanTimer);
      }
    }
  };
}
