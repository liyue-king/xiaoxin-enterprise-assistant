/**
 * 统一卡片回调分发器（任务书 §5.1 / §8；《机器人可点击交互定稿》§六.3/§六.7）。
 *
 * 目的：把卡片回调集中到一处，实现「持久动作记录 → 持久幂等 → 版本/过期校验 →
 * 权限（owner）→ 按卡/动作分派 → 读真实结果回执 → 卡片更新失败不静默」的完整闭环。
 *
 * 关键约束（老板复查「按钮执行收尾」）：
 *   ① 持久幂等以 card_actions.status 为权威（跨重启/多实例安全），不再依赖进程内 Map；
 *   ② 版本校验：动作带 expectedRevision 且业务对象当前 revision≠expected → 陈旧卡不执行；
 *   ③ 过期校验：token expires_at 过期 → 「该操作已过期」；
 *   ④ owner 权限：执行者须为该 token 的 owner（或 admin）；非 owner → 「该操作不属于你」；
 *   ⑤ 覆盖所有有副作用动作：change/approval/handoff/draft/file_import + resend_file +
 *      approve_task/reject_task + confirm_import/download_errors；跳转类（open_*）收到回调 →
 *      回「明确对象办理路径」（objectDeepLink 到该对象详情），不再含糊「点链接」；
 *   ⑥ 卡片更新失败不静默：replyOutcome 在 updateTemplateCard 失败/超窗时降级 replyStream 文本回执。
 *
 * 返回 {handled, kind, result} 供测试断言。
 */
import { ROLES, identityEntry } from '../authz.js';
import { parseHandoffEventKey } from '../collab/handoffCards.js';
import { getDb } from '../conv/db.js';
import * as _actionRegistry from './actionRegistry.js';
import { FEATURE_DISABLED_MESSAGE, isFullRelease } from '../releaseProfile.js';

const KIND_CHANGE = 'change';
const KIND_APPROVAL = 'approval';
const KIND_HANDOFF = 'handoff';
const KIND_DRAFT = 'intake_draft';
const KIND_FILE_IMPORT = 'file_import';
const KIND_ACTION = 'action'; // 通用持久动作（resend_file / approve_task / reject_task / open_* 等）
const KIND_AGENT = 'agent_confirm';
const DSH_DRAFT_OBJECT_TYPE = 'dsh_opportunity_intake';

const CHANGE_KEYS = new Set(['change_confirm', 'change_reject']);
const APPROVAL_KEYS = new Set(['ext_approve', 'ext_reject', 'ext_back', 'ext_more', 'ext_date']);

/** 跳转类动作：无回调副作用，收到回调只提示「请在手机点卡片链接打开」。 */
const JUMP_ACTIONS = new Set(['open_task', 'open_opportunity', 'open_project', 'open_file', 'view_detail']);

/** 进程内去重记忆（仅作快速短路；幂等以 DB card_actions.status 为准）。 */
const processed = new Map();
const PROCESSED_TTL_MS = 30 * 60 * 1000;

function dedupeId(eventKey, taskId, actor) {
  return `${eventKey}::${taskId || ''}::${actor || ''}`;
}

function rememberIfNew(id, kind) {
  const now = Date.now();
  const prev = processed.get(id);
  if (prev && now - prev.at < PROCESSED_TTL_MS && prev.kind === kind) return prev;
  const entry = { kind, result: null, at: now };
  processed.set(id, entry);
  if (processed.size > 2000) {
    for (const [k, v] of processed) if (now - v.at >= PROCESSED_TTL_MS) processed.delete(k);
  }
  return null;
}

function isAdminUser(actor) {
  const u = identityEntry(actor);
  return Number(u?.level || ROLES[u?.role]?.level || 0) >= 100 || u?.role === 'admin';
}

/** 分类按钮：返回 kind 或 null（未知）。兼容旧 event_key 前缀与持久 token。 */
export function classifyEventKey(eventKey) {
  const s = String(eventKey || '');
  if (s === 'agent_confirm') return KIND_AGENT;
  if (parseHandoffEventKey(s)) return KIND_HANDOFF;
  if (CHANGE_KEYS.has(s)) return KIND_CHANGE;
  if (APPROVAL_KEYS.has(s)) return KIND_APPROVAL;
  // 旧 base64 token（历史卡）
  if (isLegacyDraftActionToken(s)) return KIND_DRAFT;
  if (isLegacyFileImportActionToken(s)) return KIND_FILE_IMPORT;
  // 新 opaque token（持久动作记录）：同步查表判断动作类别
  const rec = _actionRegistry.peekCardActionSync(s);
  if (rec && rec.action) {
    if (rec.action === 'agent_confirm') return KIND_AGENT;
    if (['confirm_draft', 'fill_draft', 'edit_draft', 'cancel_draft'].includes(rec.action)) return KIND_DRAFT;
    if (['confirm_import', 'download_errors'].includes(rec.action)) return KIND_FILE_IMPORT;
    return KIND_ACTION;
  }
  return null;
}

/**
 * 异步分类：先用持久 token 解析判断动作类别（覆盖 resend_file / approve_task / reject_task / open_*）。
 * 回退到同步 classifyEventKey（含旧 token/legacy event_key）。
 */
async function classifyEventKeyAsync(eventKey) {
  const sync = classifyEventKey(eventKey);
  if (sync) return sync;
  const s = String(eventKey || '');
  if (!s || s.length < 6) return null;
  try {
    const r = await _actionRegistry.resolveAction(s);
    if (r.ok) return KIND_ACTION;
    // 已处理/过期 token 仍应能识别出动作类别，交由主流程给「已处理/过期」回执
    if (r.code === 'ALREADY_HANDLED' || r.code === 'EXPIRED') return KIND_ACTION;
  } catch { /* ignore */ }
  return null;
}

function isLegacyFileImportActionToken(key) {
  const s = String(key || '');
  if (!s || s.length < 6) return false;
  try {
    if (/^[0-9a-f]{32}$/i.test(s)) return false;
    const legacy = _actionRegistry.decodeLegacyToken(s);
    return legacy.ok && ['confirm_import', 'download_errors'].includes(legacy.action);
  } catch {
    return false;
  }
}

function isLegacyDraftActionToken(key) {
  const s = String(key || '');
  if (!s || s.length < 6) return false;
  try {
    if (/^[0-9a-f]{32}$/i.test(s)) return false;
    const legacy = _actionRegistry.decodeLegacyToken(s);
    return legacy.ok && ['confirm_draft', 'fill_draft', 'edit_draft', 'cancel_draft'].includes(legacy.action);
  } catch {
    return false;
  }
}

/** 立即把当前卡更新为「正在办理」；text_notice 与未知卡不更新。失败静默（超窗口不阻塞主流程）。 */
async function markProcessing(client, frame) {
  try {
    await client.updateTemplateCard(frame, {
      task_id: frame?.body?.event?.task_id,
      card_type: 'text_notice',
      main_title: { title: '正在办理', desc: '已收到您的操作，正在处理，请稍候…' },
    }, [frame?.body?.from?.userid]);
    return true;
  } catch {
    return false;
  }
}

/**
 * replyOutcome：统一结果回执（F11 正确回执协议 + 窗口兜底）。
 *
 * 顺序：① updateTemplateCard（若卡支持）→ ② client.sendMessage(actor, {msgtype:'markdown',markdown:{content}})
 *      → ③ replyStream（**仅当 streamId 非空**；空则跳过并记日志）→ 全部失败记脱敏日志（不吞）。
 * 不依赖旧 frame 的 streamId 做唯一兜底：sendMessage 主动推送可跨过 5 秒卡片更新窗口。
 * @param {object} client
 * @param {object} frame
 * @param {{ok?:boolean, message?:string, detail?:string, title?:string}} info
 */
async function replyOutcome(client, frame, info = {}) {
  const actor = frame?.body?.from?.userid || '';
  const taskId = frame?.body?.event?.task_id;
  const title = String(info.title || (info.ok === false ? '未完成' : '已处理')).slice(0, 40);
  const desc = String(info.message || info.detail || (info.ok === false ? '操作未能完成，请打开工作台查看最新状态后重试。' : '操作已完成。')).slice(0, 200);
  const content = `${title}：${desc}`;
  const errors = [];
  // ① 优先更新卡片
  try {
    if (typeof client.updateTemplateCard === 'function') {
      await client.updateTemplateCard(frame, {
        task_id: taskId, card_type: 'text_notice',
        main_title: { title, desc },
      }, [actor]);
      return true;
    }
  } catch (err) { errors.push(`update:${err?.code || err?.name || 'ERR'}`); }
  // ② 主动消息推送（正确消息对象）——不依赖旧 frame，跨过卡片 5 秒窗口
  try {
    if (typeof client.sendMessage === 'function' && actor) {
      await client.sendMessage(actor, { msgtype: 'markdown', markdown: { content } });
      return true;
    }
  } catch (err) { errors.push(`send:${err?.code || err?.name || 'ERR'}`); }
  // ③ 流式回执兜底：必须用有效 streamId，空则跳过（old frame 可能无 streamId）
  const streamId = frame?.streamId || frame?.body?.stream_id || '';
  if (streamId) {
    try {
      if (typeof client.replyStream === 'function') {
        await client.replyStream(frame, streamId, content, true);
        return true;
      }
    } catch (err) { errors.push(`stream:${err?.code || err?.name || 'ERR'}`); }
  } else {
    errors.push('stream:NO_STREAM_ID');
  }
  // 全部失败：脱敏日志（不吞最后失败）
  try {
    console.error(`[callbackDispatcher] replyOutcome 全部回执失败 actor=${maskActor(actor)} task=${maskId(taskId)} errs=${errors.join(',')}`);
  } catch { /* ignore */ }
  return false;
}

/** 脱敏用户 id（日志用）：保留首尾各 2 位。 */
function maskActor(actor) {
  const s = String(actor || '');
  if (s.length <= 4) return s ? `${s[0]}***` : '';
  return `${s.slice(0, 2)}***${s.slice(-2)}`;
}

/** 脱敏 id：仅保留末 4 位。 */
function maskId(id) {
  const s = String(id || '');
  return s ? `***${s.slice(-4)}` : '';
}

/**
 * dispatchCardCallback：统一回调入口。
 * @param {object} client 企微 client（updateTemplateCard / sendMessage / replyStream）
 * @param {object} frame  卡片事件帧
 * @returns {Promise<{handled:boolean, kind:string|null, result:object|boolean|null}>}
 */
export async function dispatchCardCallback(client, frame, opts = {}) {
  const event = frame?.body?.event || {};
  const taskId = event.task_id || event.taskId || '';
  const eventKey = String(event.event_key || event.eventKey || '');
  const actor = frame?.body?.from?.userid || '';
  const callbackChatid = String(frame?.body?.chatid || event.chatid || '');
  const kind = await classifyEventKeyAsync(eventKey);

  // 未知按钮：忽略并回「该操作无法处理」（不抛错）
  if (!kind) {
    if (eventKey) {
      await replyOutcome(client, frame, { ok: false, title: '该操作无法处理', message: '按钮已失效或类型未知，请打开工作台查看最新状态。' });
    }
    return { handled: false, kind: null, result: null };
  }

  // ① 立即更新为「正在办理」——必须先于任何慢操作/AI/业务写入（5 秒窗口）
  await markProcessing(client, frame);

  // ①b 进程内快速短路（仅优化；权威幂等在 DB card_actions）。
  //     对无可持久记录的历史 event_key（如 change_confirm / ext_approve），内存去重仍承担幂等。
  const dedupe = dedupeId(eventKey, taskId, actor);
  const seen = rememberIfNew(dedupe, kind);

  // ② 解析持久动作记录（含 owner/chatid/expectedRevision/status）
  let resolved = null;
  try {
    resolved = await _actionRegistry.resolveAction(eventKey);
  } catch { resolved = null; }

  // ②a F03：**先鉴权再披露**。凡能解析到动作记录（含 ALREADY_HANDLED / EXPIRED）且带 owner，
  //     在任何结果/进度/错误披露之前，先核对 actor 已登记(verified) 且为 owner（或 admin）。
  //     未授权 → 一律只回通用「该操作无法处理」，不泄露任何结果内容。
  const hasOwnerRecord = resolved && resolved.ownerUserid;
  if (hasOwnerRecord) {
    const ownerOk = resolved.ownerUserid === actor || isAdminUser(actor);
    const verifiedOk = identityEntry(actor)?.verified === true;
    if (!ownerOk || !verifiedOk) {
      const msg = !verifiedOk ? '该操作无法处理，请先完成身份认证后重新发起。' : '该操作不属于你，无法处理。';
      await replyOutcome(client, frame, { ok: false, title: '该操作无法处理', message: msg });
      return { handled: true, kind, result: { ok: false, code: !verifiedOk ? 'UNVERIFIED' : 'NOT_OWNER' } };
    }
  }
  if (resolved?.chatid && String(resolved.chatid) !== callbackChatid) {
    await replyOutcome(client, frame, {
      ok: false,
      title: '该操作无法处理',
      message: '该操作不属于当前会话，请回到原会话重试。',
    });
    return { handled: true, kind, result: { ok: false, code: 'WRONG_CHAT' } };
  }

  // ②b F10：旧构造 base64 token 不作为执行凭证 —— 不披露、不执行，只提示重新发起。
  if (resolved && resolved.ok && resolved.legacy) {
    await replyOutcome(client, frame, { ok: false, title: '该操作无法处理', message: '该操作已失效，请重新发起操作。' });
    return { handled: true, kind, result: { ok: false, code: 'LEGACY_TOKEN' } };
  }

  // 内存去重短路（已鉴权后）：同 actor 重复点击 → 回放结果
  if (seen) {
    const summary = seen.result ? (seen.result.message || seen.result.title || '已处理') : '已处理';
    await replyOutcome(client, frame, {
      ok: seen.result?.ok !== false,
      title: '该操作已处理过',
      message: `该操作已处理过，结果：${String(summary).slice(0, 100)}`,
    });
    return { handled: true, kind, result: { ...(seen.result || {}), replayed: true } };
  }

  // ②c 持久幂等：已处理过 → 已在上方鉴权；回结果，不执行业务（DB 为准，跨重启/多实例安全）
  if (resolved && !resolved.ok && resolved.code === 'ALREADY_HANDLED') {
    const summary = resolved.result
      ? (resolved.result.message || resolved.result.title || (resolved.result.ok === false ? '未完成' : '已处理'))
      : '已处理';
    await replyOutcome(client, frame, {
      ok: resolved.result?.ok !== false,
      title: '该操作已处理过',
      message: `该操作已处理过，结果：${String(summary).slice(0, 100)}`,
    });
    return { handled: true, kind, result: { ...(resolved.result || {}), replayed: true } };
  }

  // ②d 过期校验：token 过期 → 「该操作已过期」（已在 ②a 鉴权）
  if (resolved && !resolved.ok && resolved.code === 'EXPIRED') {
    await replyOutcome(client, frame, { ok: false, title: '操作已过期', message: '该操作已过期，请重新发起。' });
    return { handled: true, kind, result: { ok: false, code: 'EXPIRED' } };
  }

  // ③ owner 权限（无 owner 记录的 PENDING 记录此处兜底；有 owner 的已在 ②a 校验）
  if (resolved && resolved.ok && resolved.ownerUserid && resolved.ownerUserid !== actor && !isAdminUser(actor)) {
    await replyOutcome(client, frame, { ok: false, title: '无权操作', message: '该操作不属于你。' });
    return { handled: true, kind, result: { ok: false, code: 'NOT_OWNER' } };
  }

  if (!isFullRelease()) {
    const targetType = String(resolved?.objectType || '').toLowerCase();
    const action = String(resolved?.action || '').toLowerCase();
    const allowed = kind === KIND_AGENT
      || kind === KIND_CHANGE
      || (
        kind === KIND_DRAFT
        && [
          'customer',
          'opportunity',
          'opportunity_draft',
          'opportunity_intake',
          DSH_DRAFT_OBJECT_TYPE,
        ].includes(targetType)
      )
      || (kind === KIND_ACTION && ['open_opportunity', 'open_file', 'resend_file'].includes(action));
    if (!allowed) {
      await replyOutcome(client, frame, { ok: false, title: '该功能暂未开放', message: FEATURE_DISABLED_MESSAGE });
      return { handled: true, kind, result: { ok: false, code: 'FEATURE_DISABLED' } };
    }
  }

  // ④ 版本校验：动作带 expectedRevision 且业务对象当前 revision 不同 → 陈旧卡不执行
  if (resolved && resolved.ok && resolved.expectedRevision != null) {
    const current = currentObjectRevision(resolved);
    if (current != null && Number(current) !== Number(resolved.expectedRevision)) {
      await replyOutcome(client, frame, {
        ok: false, title: '卡片已过期', message: '该卡片已过期，请刷新最新版本后重试。',
      });
      return { handled: true, kind, result: { ok: false, code: 'STALE' } };
    }
  }

  // ⑤ 已认证校验
  if (identityEntry(actor)?.verified !== true) {
    await replyOutcome(client, frame, { ok: false, title: '账号未认证', message: '账号未认证，请先绑定企业微信身份。' });
    processed.set(dedupeId(eventKey, taskId, actor), { kind, result: { ok: false, message: '账号未认证' }, at: Date.now() });
    return { handled: true, kind, result: { ok: false, code: 'UNVERIFIED' } };
  }

  const dshConfirmationContext = (
    resolved?.ok
    && kind === KIND_DRAFT
    && resolved?.objectType === DSH_DRAFT_OBJECT_TYPE
  )
    ? resolveDshConfirmationContext(resolved, actor)
    : null;
  if (
    resolved?.ok
    && kind === KIND_DRAFT
    && resolved?.objectType === DSH_DRAFT_OBJECT_TYPE
    && !dshConfirmationContext
  ) {
    await replyOutcome(client, frame, {
      ok: false,
      title: '确认卡已过期',
      message: '草稿版本或确认入口已失效，请重新查看最新草稿后再确认。',
    });
    return {
      handled: true,
      kind,
      result: { ok: false, code: 'STALE_DSH_CONFIRMATION' },
    };
  }

  // ⑤b F09 原子领取：写性持久动作（resend_file/approve_task/reject_task/confirm_import 等）
  //     必须在执行前 CAS 领取，保证跨进程/重启「一次办理」。IN_PROGRESS → 回「处理中」不重复执行。
  //     导航/编辑类（edit_draft/open_* / view_detail 等）不 claim（可重复打开）。
  const isPersistentAction = Boolean(resolved && resolved.ok && resolved.executable && resolved.token);
  const needClaim = isPersistentAction
    && (kind === KIND_ACTION || kind === KIND_FILE_IMPORT || kind === KIND_DRAFT)
    && _actionRegistry.isWriteAction(resolved.action);
  if (needClaim) {
    let claim;
    try {
      claim = await _actionRegistry.claimAction(eventKey, actor);
    } catch { claim = { ok: false, code: 'CLAIM_ERROR' }; }
    if (!claim.ok) {
      if (claim.code === 'IN_PROGRESS') {
        await replyOutcome(client, frame, { ok: true, title: '处理中', message: '该操作正在办理中，请稍候，勿重复点击。' });
        return { handled: true, kind, result: { ok: false, code: 'IN_PROGRESS' } };
      }
      if (claim.code === 'ALREADY_HANDLED') {
        const summary = claim.result
          ? (claim.result.message || claim.result.title || (claim.result.ok === false ? '未完成' : '已处理'))
          : '已处理';
        await replyOutcome(client, frame, {
          ok: claim.result?.ok !== false,
          title: '该操作已处理过',
          message: `该操作已处理过，结果：${String(summary).slice(0, 100)}`,
        });
        return { handled: true, kind, result: { ...(claim.result || {}), replayed: true } };
      }
      if (claim.code === 'EXPIRED') {
        await replyOutcome(client, frame, { ok: false, title: '操作已过期', message: '该操作已过期，请重新发起。' });
        return { handled: true, kind, result: { ok: false, code: 'EXPIRED' } };
      }
      // 其它（INVALID_TOKEN/NOT_CLAIMABLE/CLAIM_ERROR）→ 不执行，回执不静默
      await replyOutcome(client, frame, { ok: false, title: '该操作无法处理', message: '按钮已失效，请打开工作台查看最新状态。' });
      return { handled: true, kind, result: { ok: false, code: claim.code || 'NOT_CLAIMABLE' } };
    }
  }

  // ⑥ 分派处理
  let result = null;
  try {
    if (kind === KIND_CHANGE) {
      const { handleChangeCardClick } = await import('../collab/changeCards.js');
      result = await runHandler(handleChangeCardClick, client, frame, kind, eventKey);
    } else if (kind === KIND_APPROVAL) {
      const { handleApprovalClick } = await import('../collab/approvalCards.js');
      result = await runHandler(handleApprovalClick, client, frame, kind, eventKey);
    } else if (kind === KIND_HANDOFF) {
      const { handleHandoffCardClick } = await import('../collab/handoffCards.js');
      result = await runHandler(handleHandoffCardClick, client, frame, kind, eventKey, opts);
    } else if (kind === KIND_DRAFT) {
      if (resolved?.objectType === DSH_DRAFT_OBJECT_TYPE) {
        const { handleText } = await import('../../router.js');
        const confirmationAction = resolved.action === 'cancel_draft'
          ? 'cancel'
          : 'confirm';
        const reply = await handleText({
          userid: actor,
          content: confirmationAction === 'cancel' ? '取消' : '确认',
          chattype: dshConfirmationContext.chattype,
          chatid: dshConfirmationContext.chatid,
          msgid: `dsh-card-${eventKey}`,
          msgTime: new Date(),
          mode: 'agent',
          requestKey: `dsh-card:${eventKey}`,
          confirmationId: dshConfirmationContext.draftId,
          confirmationAction,
          confirmationTarget: {
            draftId: dshConfirmationContext.draftId,
            expectedRevision: dshConfirmationContext.expectedRevision,
            runId: dshConfirmationContext.runId,
          },
        });
        const delivered = reply?.response && typeof reply.response === 'object'
          ? {
            ...reply.response,
            runId: reply.response.runId || reply.meta?.runId || null,
          }
          : reply;
        const replyStatus = String(delivered?.status || 'unknown').toLowerCase();
        const replyOk = ['completed', 'ok', 'succeeded', 'cancelled'].includes(replyStatus);
        const replyProcessing = replyStatus === 'processing';
        result = {
          ...reply,
          ok: replyOk,
          handled: true,
          kind,
          eventKey,
          action: resolved.action,
          runId: delivered?.runId || null,
        };
        await replyOutcome(client, frame, {
          ok: replyOk,
          title: delivered?.title || (
            replyOk
              ? '操作完成'
              : replyProcessing
                ? '操作处理中'
                : '操作未完成'
          ),
          message: delivered?.summary || (
            replyOk
              ? '已按当前草稿版本处理。'
              : replyProcessing
                ? '请求已受理，请稍后查看最新草稿状态，不要重复点击。'
              : '未完成，请重新查看草稿后再确认。'
          ),
        });
      } else {
        const { handleIntakeCardClick } = await import('../collab/opportunityIntake.js');
        result = await runHandler(handleIntakeCardClick, client, frame, kind, eventKey);
      }
    } else if (kind === KIND_AGENT) {
      const { handleAgentConfirmClick } = await import('../agent/confirmations.js');
      result = await handleAgentConfirmClick(client, frame, eventKey, actor, resolved);
    } else if (kind === KIND_FILE_IMPORT) {
      result = await handleFileImportClick(client, frame, eventKey, actor);
    } else if (kind === KIND_ACTION) {
      result = await handleActionCallback(client, frame, eventKey, actor, resolved, opts);
    }
  } catch (error) {
    // 异常不静默吞：给 actor 可见回执（不抛英文堆栈）
    await replyOutcome(client, frame, { ok: false, title: '办理出现异常', message: '系统繁忙，请稍后重试或到工作台查看。' });
    // F09：异常时释放领取（重排 PENDING 供重试；业务幂等防重复）
    if (needClaim) {
      try { await _actionRegistry.releaseAction(eventKey, { requeue: true, by: actor }); } catch { /* ignore */ }
    }
    processed.set(dedupeId(eventKey, taskId, actor), { kind, result: { ok: false, code: 'EXCEPTION', message: '办理出现异常，请到工作台查看' }, at: Date.now() });
    return { handled: true, kind, result: { ok: false, code: 'EXCEPTION' } };
  }

  // ⑦ 落处理结果（幂等权威）：成功 HANDLED + result；失败 FAILED + error
  if (resolved && resolved.ok) {
    try {
      await _actionRegistry.markActionHandled(eventKey, {
        status: result && result.ok === false ? 'FAILED' : 'HANDLED',
        result: result || {},
        by: actor,
      });
    } catch { /* ignore */ }
  }

  processed.set(dedupeId(eventKey, taskId, actor), { kind, result: result || {}, at: Date.now() });
  return { handled: true, kind, result };
}

/**
 * 读取业务对象当前 revision（供版本校验）。覆盖：
 *   · change_drafts（draftId / objectType=opportunity_draft 时的 draft_id）
 *   · task_work（objectType=task 时 objectId 为 taskId）
 * 无对应对象 / 读取失败 → null（不做版本拦截，交由业务层幂等/状态机兜底）。
 */
function currentObjectRevision(resolved) {
  try {
    const db = getDb();
    // 草稿
    const draftId = resolved.draftId
      || (resolved.objectType === 'opportunity_draft' ? resolved.objectId : null);
    if (draftId) {
      const row = db.prepare('SELECT revision FROM change_drafts WHERE id=?').get(String(draftId));
      if (row) return Number(row.revision);
    }
    // 任务
    if (resolved.objectType === 'task' && resolved.objectId) {
      const row = db.prepare('SELECT revision FROM task_work WHERE task_id=?').get(String(resolved.objectId));
      if (row) return Number(row.revision);
    }
    return null;
  } catch {
    return null;
  }
}

function conversationScopeForActor(scopeKey, actor) {
  const scope = String(scopeKey || '').trim();
  const actorSuffix = `:${String(actor || '').trim()}`;
  if (!scope || !actorSuffix.slice(1) || !scope.endsWith(actorSuffix)) return null;
  const withoutActor = scope.slice(0, -actorSuffix.length);
  const separator = withoutActor.indexOf(':');
  if (separator <= 0) return null;
  const chattype = withoutActor.slice(0, separator);
  const chatid = withoutActor.slice(separator + 1);
  if (!['single', 'group'].includes(chattype) || !chatid) return null;
  return { chattype, chatid };
}

function resolveDshConfirmationContext(resolved, actor, now = Date.now()) {
  if (
    resolved?.objectType !== DSH_DRAFT_OBJECT_TYPE
    || !['confirm_draft', 'cancel_draft'].includes(String(resolved?.action || ''))
    || !resolved?.draftId
    || !resolved?.requestId
    || !Number.isInteger(Number(resolved.expectedRevision))
    || Number(resolved.expectedRevision) < 0
  ) {
    return null;
  }
  const conversation = conversationScopeForActor(resolved.requestId, actor);
  if (!conversation) return null;
  try {
    const row = getDb().prepare(
      `SELECT run_id, expires_at
       FROM dsh_intake_presentations
       WHERE tenant='demo' AND actor_userid=? AND scope_key=? AND draft_id=?
         AND revision=? AND status='PRESENTED'
       ORDER BY created_at DESC
       LIMIT 1`,
    ).get(
      String(actor),
      String(resolved.requestId),
      String(resolved.draftId),
      Number(resolved.expectedRevision),
    );
    if (!row?.run_id) return null;
    const expiresAt = Date.parse(String(row.expires_at || ''));
    if (Number.isFinite(expiresAt) && expiresAt <= Number(now)) return null;
    return {
      ...conversation,
      runId: String(row.run_id),
      scopeKey: String(resolved.requestId),
      draftId: String(resolved.draftId),
      expectedRevision: Number(resolved.expectedRevision),
    };
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------
 * 通用持久动作 handler（KIND_ACTION）
 * ------------------------------------------------------------------ */
async function handleActionCallback(client, frame, token, actor, resolved, opts) {
  const taskId = frame?.body?.event?.task_id;

  // 解析失败（非 ALREADY_HANDLED/EXPIRED，前面已处理）——未知/非法
  if (!resolved || !resolved.ok) {
    await replyOutcome(client, frame, { ok: false, title: '该操作无法处理', message: '按钮已失效，请打开工作台查看最新状态。' });
    return { ok: false, code: (resolved && resolved.code) || 'INVALID_TOKEN' };
  }

  const action = resolved.action;

  // 跳转类：无回调副作用，但必须回「明确的对象办理路径」（F15）——用 objectDeepLink 生成
  // 该对象详情深链，而不是含糊的「请点击链接」。
  if (JUMP_ACTIONS.has(action)) {
    const { objectDeepLink } = await import('../workbenchLinks.js');
    const typeMap = {
      open_task: 'task', open_opportunity: 'opportunity', open_project: 'project',
      open_file: 'artifact', view_detail: resolved.objectType || null,
    };
    const objectType = typeMap[action] || resolved.objectType || null;
    let link = null;
    if (objectType && resolved.objectId) {
      try { link = objectDeepLink({ objectType, id: resolved.objectId }); } catch { link = null; }
    }
    const pageLabel = { task: '任务办理页', opportunity: '商机详情页', project: '项目详情页', artifact: '文件中心', change_draft: '确认中心草稿页' }[objectType] || '工作台对应页';
    if (link && link.url) {
      await replyOutcome(client, frame, {
        ok: true, title: '请打开办理页',
        message: `请在手机上打开「${pageLabel}」办理：${link.url}`,
      });
      return { ok: true, jump: true, action, objectType, objectId: resolved.objectId || null, deepLink: link.url, path: link.path };
    }
    if (link && link.path) {
      await replyOutcome(client, frame, {
        ok: true, title: '请打开办理页',
        message: `请在手机上打开「${pageLabel}」办理（工作台内）。`,
      });
      return { ok: true, jump: true, action, objectType, objectId: resolved.objectId || null, path: link.path };
    }
    await replyOutcome(client, frame, {
      ok: true, title: '请在工作台办理',
      message: '该对象详情请在工作台对应业务页查看与办理（入口：工作台 → 对应业务页）。',
    });
    return { ok: true, jump: true, action, objectType, objectId: resolved.objectId || null };
  }

  if (action === 'resend_file') {
    return handleResendFile(client, frame, resolved, actor, opts);
  }
  if (action === 'approve_task' || action === 'reject_task') {
    return handleReviewTask(client, frame, resolved, actor, action === 'approve_task');
  }
  if (
    action === 'cancel'
    && resolved.objectType === 'agent_confirmation'
    && resolved.objectId
  ) {
    const { handleAgentCancelClick } = await import('../agent/confirmations.js');
    const cancelled = await handleAgentCancelClick(
      client,
      frame,
      token,
      actor,
      resolved,
    );
    if (cancelled.ok) {
      await replyOutcome(client, frame, {
        ok: true,
        title: cancelled.replayed ? '该确认已取消' : '已取消',
        message: '项目编号确认单已取消，本次没有登记或删除编号。',
      });
      return { ...cancelled, action };
    }
    const messages = {
      ALREADY_SUCCEEDED: '该编号已经登记，不能取消。',
      IN_PROGRESS: '该编号正在登记，请稍后查询结果。',
      UNKNOWN: '登记结果待核对，暂时不能取消。',
      EXPIRED: '该确认单已经过期，本次没有改动数据。',
      BAD_STATE: '该确认单已结束，本次没有改动数据。',
      FORBIDDEN: '该确认单不属于当前员工。',
      NOT_FOUND: '没有找到该确认单。',
    };
    await replyOutcome(client, frame, {
      ok: false,
      title: '取消未完成',
      message: messages[cancelled.code] || '该确认单无法取消，本次没有改动数据。',
    });
    return { ...cancelled, action };
  }

  // 其它动作类别若落到这里（例如 change/handoff 的 token 化），回「无法处理」不报错
  await replyOutcome(client, frame, { ok: false, title: '该操作无法处理', message: '该操作暂不支持在此处理，请打开工作台。' });
  return { ok: false, code: 'UNSUPPORTED_ACTION', action };
}

/** resend_file：复用 artifact 真发（有 frame → replyMedia；无 frame → sendMediaMessage）。 */
async function handleResendFile(client, frame, resolved, actor, opts = {}) {
  const artifactId = resolved.objectId || resolved.requestId;
  if (!artifactId) {
    await replyOutcome(client, frame, { ok: false, title: '文件不存在', message: '找不到要重新发送的文件，请在工作台文件中心查看。' });
    return { ok: false, code: 'NO_ARTIFACT', action: 'resend_file' };
  }
  const { getArtifact } = await import('../collab/fileImportStore.js');
  const rec = getArtifact(artifactId);
  if (!rec) {
    await replyOutcome(client, frame, { ok: false, title: '文件不存在', message: '该文件已不存在，请重新导出。' });
    return { ok: false, code: 'NOT_FOUND', action: 'resend_file' };
  }
  // F10：不依赖 token 的 owner 可选字段，自身重查 actor 对 artifact 的所有者权限。
  const artOwner = rec.ownerUserid != null ? rec.ownerUserid : rec.owner_userid;
  if (!artOwner || (artOwner !== actor && !isAdminUser(actor))) {
    await replyOutcome(client, frame, { ok: false, title: '无权操作', message: '该文件不属于你，无法重新发送。' });
    return { ok: false, code: 'NOT_OWNER', action: 'resend_file' };
  }
  // chatid 有值必核验：若 token 指定了 chatid，必须与会话/帧 chatid 一致（admin 可越）
  const tokenChat = resolved.chatid || '';
  const frameChat = frame?.body?.chatid || frame?.body?.chat_id || '';
  if (tokenChat && frameChat && tokenChat !== frameChat && !isAdminUser(actor)) {
    await replyOutcome(client, frame, { ok: false, title: '无权操作', message: '该操作不属于当前会话。' });
    return { ok: false, code: 'CHAT_MISMATCH', action: 'resend_file' };
  }
  const { deliverArtifact } = await import('../export/deliver.js');
  const chatid = resolved.chatid || frame?.body?.chatid || frame?.body?.chat_id || '';
  let dres;
  try {
    dres = await deliverArtifact(client, frame || null, {
      artifactId: rec.id, path: rec.storagePath, filename: rec.filename,
    }, { chatid, reDeliveryId: opts.reDeliveryId });
  } catch (err) {
    await replyOutcome(client, frame, { ok: false, title: '重发失败', message: '文件重新发送未成功，请稍后重试。' });
    return { ok: false, code: 'DELIVER_EXCEPTION', action: 'resend_file' };
  }
  if (dres && dres.ok) {
    await replyOutcome(client, frame, { ok: true, title: '已重新发送', message: `文件「${rec.filename}」已重新发送。` });
    return { ok: true, action: 'resend_file', status: dres.status, mediaId: dres.mediaId };
  }
  await replyOutcome(client, frame, { ok: false, title: '重发未成功', message: `文件重新发送未成功（${dres?.status || 'FAILED'}），可在文件中心下载。` });
  return { ok: false, code: 'DELIVER_FAILED', action: 'resend_file', status: dres?.status };
}

/** approve_task / reject_task：调 collab.actions.reviewTask（真实验收）。 */
async function handleReviewTask(client, frame, resolved, actor, approve) {
  const taskId = resolved.objectId || resolved.requestId;
  if (!taskId) {
    await replyOutcome(client, frame, { ok: false, title: '任务不存在', message: '找不到对应任务，请打开工作台。' });
    return { ok: false, code: 'NO_TASK', action: approve ? 'approve_task' : 'reject_task' };
  }
  const { reviewTask } = await import('../collab/actions.js');
  const { resolveUser } = await import('../authz.js');
  let user;
  try {
    user = resolveUser(actor);
  } catch {
    const u = identityEntry(actor);
    user = { userid: actor, name: u?.name || actor, roleCode: u?.role || '', level: Number(u?.level || ROLES[u?.role]?.level || 0) };
  }
  const note = resolved.note || undefined;
  let r;
  try {
    r = reviewTask(user, taskId, { approve, note });
  } catch (err) {
    await replyOutcome(client, frame, { ok: false, title: '验收失败', message: '验收处理出现异常，请稍后重试。' });
    return { ok: false, code: 'EXCEPTION', action: approve ? 'approve_task' : 'reject_task' };
  }
  if (r && r.ok) {
    await replyOutcome(client, frame, { ok: true, title: approve ? '已同意' : '已退回', message: approve ? '任务已通过验收。' : '任务已退回，需重新处理。' });
    return { ok: true, action: approve ? 'approve_task' : 'reject_task', status: r.task?.status };
  }
  await replyOutcome(client, frame, { ok: false, title: '验收未完成', message: (r && r.message) || '未能完成验收，请在任务详情查看。' });
  return { ok: false, code: (r && r.code) || 'FAILED', action: approve ? 'approve_task' : 'reject_task' };
}

/**
 * C16 文件导入确认卡回调：确认导入（confirm_import）→ doImport；查看错误清单（download_errors）→ 给 artifact 入口。
 */
async function handleFileImportClick(client, frame, eventKey, actor) {
  const r = await _actionRegistry.resolveAction(eventKey);
  const taskId = frame?.body?.event?.task_id;
  // F10：旧构造 token 不作为执行凭证
  if (r && r.ok && r.legacy) {
    await replyOutcome(client, frame, { ok: false, title: '该操作无法处理', message: '该操作已失效，请重新发起导入。' });
    return { handled: true, ok: false, action: 'unknown', result: { ok: false, code: 'LEGACY_TOKEN' } };
  }
  if (!r.ok) {
    await replyOutcome(client, frame, { ok: false, title: '该操作无法处理', message: '按钮已失效，请重新发起导入。' });
    return { handled: false, ok: false, action: 'unknown', result: { ok: false, code: r.code } };
  }
  const batchId = r.objectId;

  const excel = await import('../../excel.js').catch(() => null);
  if (!excel) {
    await replyOutcome(client, frame, { ok: false, title: '导入功能不可用', message: '导入功能暂不可用，请稍后重试。' });
    return { handled: true, ok: false, action: r.action, result: { ok: false, code: 'NO_EXCEL' } };
  }

  // F10：自身重查 actor 对该导入批次的所有者权限（不依赖 token 的 owner 可选字段）。
  const batchRec = excel.getImport ? excel.getImport(batchId) : null;
  if (batchRec && batchRec.userid && batchRec.userid !== actor && !isAdminUser(actor)) {
    await replyOutcome(client, frame, { ok: false, title: '无权操作', message: '该导入批次不属于你。' });
    return { handled: true, ok: false, action: r.action, result: { ok: false, code: 'NOT_OWNER' } };
  }

  if (r.action === 'download_errors') {
    const rec = excel.getImport(batchId);
    if (!rec) {
      await replyOutcome(client, frame, { ok: false, title: '找不到该导入批次', message: '该导入批次已不存在。' });
      return { handled: true, ok: false, action: r.action, result: { ok: false, code: 'NOT_FOUND' } };
    }
    const arts = excel.artifactsForBatch(batchId);
    const art = arts.find((a) => a.kind === 'import_error_csv') || arts[0] || null;
    const { objectDeepLink } = await import('../workbenchLinks.js');
    const link = art ? objectDeepLink({ objectType: 'artifact', id: art.id }) : null;
    const desc = art
      ? `错误清单已生成（${rec.bad?.length || 0} 行）。${link?.url ? `下载：${link.url}` : '可在工作台文件中心查看。'}`
      : '该批次没有错误行。';
    await replyOutcome(client, frame, { ok: true, title: '错误清单', message: String(desc).slice(0, 160) });
    return {
      handled: true, ok: true, action: r.action,
      result: { ok: true, artifactId: art?.id || null, downloadUrl: link?.url || null, badCount: rec.bad?.length || 0 },
    };
  }

  // confirm_import：幂等 + 真正导入
  const rec = excel.getImport(batchId);
  if (!rec) {
    await replyOutcome(client, frame, { ok: false, title: '找不到该导入批次', message: '该导入批次已不存在。' });
    return { handled: true, ok: false, action: r.action, result: { ok: false, code: 'NOT_FOUND', message: '找不到该导入批次' } };
  }
  if (rec.status !== 'pending') {
    const msg = rec.status === 'confirmed' ? '该批次已处理过（已导入）' : `该批次状态为「${rec.status}」，不可导入`;
    await replyOutcome(client, frame, { ok: true, title: '该操作已处理过', message: msg.slice(0, 100) });
    return { handled: true, ok: true, action: r.action, replayed: true, result: { ok: true, replayed: true, message: msg } };
  }

  const u = identityEntry(actor) || { userid: actor, name: actor };
  const result = await excel.doImport(u, rec.kind, rec.good || []);
  excel.confirmImportBatch(batchId);

  const card = excel.renderImportResult(rec.kind, result, { batchId });
  const summary = card?.summary || `已导入 ${result.created} 条`;
  await replyOutcome(client, frame, { ok: true, title: (card?.title || '导入完成').slice(0, 40), message: String(summary).slice(0, 160) });

  return {
    handled: true, ok: true, action: r.action,
    result: { ok: true, created: result.created, skipped: (result.errors || []).length, batchId },
  };
}

/** 调用既有 handler 并统一回执。handler 抛错时在此兜底。 */
async function runHandler(handler, client, frame, kind, eventKey, extraOpts) {
  const returned = extraOpts ? await handler(client, frame, extraOpts) : await handler(client, frame);
  if (returned && typeof returned === 'object') {
    const inner = returned.result && typeof returned.result === 'object' ? returned.result : {};
    return {
      ...inner,
      ok: Boolean(inner.ok ?? returned.handled),
      handled: Boolean(returned.handled),
      kind,
      eventKey,
      ...(returned.action ? { action: returned.action } : {}),
    };
  }
  const handled = returned;
  return { ok: Boolean(handled), handled: Boolean(handled), kind, eventKey };
}

/** 测试用：清空去重记忆。 */
export function __resetDispatcherForTest() {
  processed.clear();
}
