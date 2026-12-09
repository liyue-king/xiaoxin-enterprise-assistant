/**
 * 原生文件投递（C17）：把 artifact 通过企微 SDK 真发出去。
 *
 * 关键约束（定稿 §四 C17 + §六.1 发送器必须实际调用 SDK）：
 *   ① 必须真调 client.uploadMedia(buffer, { type:'file', filename }) → 拿 media_id；
 *   ② 必须真调 client.replyMedia(frame, 'file', media_id)（有 frame 被动回复）；
 *      无 frame 但有 chatid → client.sendMediaMessage(chatid, 'file', media_id)；
 *   ③ 投递结果如实落 deliveries：成功 SENT、失败 FAILED、超时/网络 UNKNOWN，绝不伪装成功；
 *   ④ 重试只重发媒体、不重复生成文件：artifact 复用（读同一 path），delivery 记录 attempts。
 *
 * client 可被 mock 注入（有 uploadMedia/replyMedia/sendMediaMessage 即可），用于测试断言参数。
 */
import fs from 'node:fs';
import {
  createDelivery,
  updateDelivery,
  getArtifact,
} from '../collab/fileImportStore.js';

/** 是否为「结果未知」类错误（超时/网络抖动）——此时实际可能已送达，不标 SENT 也不标 FAILED 的绝对失败。 */
function isUnknownError(err) {
  const code = String(err?.code || '').toUpperCase();
  const name = String(err?.name || '');
  const msg = String(err?.message || '');
  if (['ETIMEDOUT', 'ECONNRESET', 'ECONNABORTED', 'EAI_AGAIN', 'ENETUNREACH', 'EPIPE', 'ESOCKETTIMEDOUT'].includes(code)) return true;
  if (name === 'AbortError' || name === 'TimeoutError') return true;
  if (/timeout|timed out|超时|socket hang up|network|ECONNRESET|ETIMEDOUT/i.test(msg)) return true;
  return false;
}

/**
 * deliverArtifact：把 artifact 原生发送到企微。
 *
 * @param {object} client  企微 client（可 mock：需 uploadMedia/replyMedia/sendMediaMessage）
 * @param {object|null} frame  消息帧（有则被动回复 replyMedia；无则用 chatid 主动发）
 * @param {{artifactId?:string, id?:string, path?:string, storagePath?:string, filename:string, size?:number}} artifact
 *        artifact 可为 saveArtifactRecord 返回值（含 artifactId/path/filename）或 getArtifact() 返回。
 * @param {{chatid?:string, reDeliveryId?:string, deliveryId?:string}} [opts]
 *        reDeliveryId/deliveryId 提供时复用该投递记录（重发场景，attempts 累加）。
 * @returns {Promise<{ok:boolean, status:string, mediaId:string|null, deliveryId:string, error?:string}>}
 */
export async function deliverArtifact(client, frame, artifact, opts = {}) {
  const art = artifact || {};
  const artifactId = String(art.artifactId || art.id || '');
  // 实体文件路径：优先传入的 path/storagePath；否则按 artifactId 回查 artifacts 表
  let filePath = art.path || art.storagePath || '';
  let filename = art.filename || '';
  if ((!filePath || !filename) && artifactId) {
    const rec = getArtifact(artifactId);
    if (rec) {
      filePath = filePath || rec.storagePath;
      filename = filename || rec.filename;
    }
  }

  const chatid = String(opts.chatid || frame?.body?.chatid || frame?.body?.chat_id || '');

  // 投递记录：重发复用（attempts 累加），首发新建
  const reuseId = opts.reDeliveryId || opts.deliveryId || '';
  let deliveryId = reuseId;
  let attempts = 1;
  if (reuseId) {
    const { getDelivery } = await import('../collab/fileImportStore.js');
    const prev = getDelivery(reuseId);
    if (!prev) {
      // 指定的投递记录不存在：新建，避免更新空记录导致状态不落库
      deliveryId = createDelivery({ artifactId, chatid });
      updateDelivery(deliveryId, { status: 'SENDING', attempts: 1 });
    } else {
      attempts = (Number(prev.attempts) || 0) + 1;
      updateDelivery(reuseId, { status: 'SENDING', attempts });
    }
  } else {
    deliveryId = createDelivery({ artifactId, chatid });
    updateDelivery(deliveryId, { status: 'SENDING', attempts: 1 });
  }

  const fail = (status, error) => ({
    ok: false, status, mediaId: null, deliveryId, error: String(error || ''),
  });

  // 前置校验：文件必须存在（artifact 复用，不重复生成）
  if (!filePath) return setFailedAndReturn(fail('FAILED', 'artifact 缺少文件路径'));
  let buffer;
  try {
    buffer = fs.readFileSync(filePath);
  } catch (err) {
    return setFailedAndReturn(fail('FAILED', `读取文件失败：${err.message}`));
  }

  // ① 上传媒体（真调 SDK）：type 固定 'file'
  let up;
  try {
    up = await client.uploadMedia(buffer, { type: 'file', filename });
  } catch (err) {
    const status = isUnknownError(err) ? 'UNKNOWN' : 'FAILED';
    return setFailedAndReturn(fail(status, `上传失败：${err.message}`));
  }
  const mediaId = up?.media_id || up?.mediaId || up?.media?.media_id || null;
  if (!mediaId) {
    return setFailedAndReturn(fail('FAILED', '上传未返回 media_id'));
  }
  // 回填 media_id（供排查/重发）
  updateDelivery(deliveryId, { mediaId, transportRequestId: mediaId });

  // ② 发送：有 frame → replyMedia；无 → sendMediaMessage(chatid)
  try {
    if (frame) {
      await client.replyMedia(frame, 'file', mediaId);
    } else if (chatid) {
      await client.sendMediaMessage(chatid, 'file', mediaId);
    } else {
      // 既无 frame 又无 chatid：无法发送（不伪装成功）
      return setFailedAndReturn(fail('FAILED', '缺少回复目标（无 frame 且无 chatid）'), { mediaId });
    }
  } catch (err) {
    const status = isUnknownError(err) ? 'UNKNOWN' : 'FAILED';
    return setFailedAndReturn(fail(status, `发送失败：${err.message}`), { mediaId });
  }

  // ③ 成功
  updateDelivery(deliveryId, { status: 'SENT', sentAt: new Date().toISOString(), lastError: null });
  return { ok: true, status: 'SENT', mediaId, deliveryId };

  /** 统一失败收尾：写 FAILED/UNKNOWN + last_error，返回结果（mediaId 可能已拿到）。 */
  function setFailedAndReturn(result, extra = {}) {
    updateDelivery(deliveryId, {
      status: result.status,
      lastError: result.error,
      ...(extra.mediaId ? { mediaId: extra.mediaId, transportRequestId: extra.mediaId } : {}),
    });
    return { ...result, ...extra, ok: false };
  }
}

/**
 * deliverArtifactByRef：按 artifactId 从 artifacts 表取元数据后再投递（便于消息侧无完整对象时调用）。
 */
export async function deliverArtifactByRef(client, frame, artifactId, opts = {}) {
  const rec = getArtifact(artifactId);
  if (!rec) {
    return { ok: false, status: 'FAILED', mediaId: null, deliveryId: '', error: 'artifact 不存在' };
  }
  return deliverArtifact(client, frame, { artifactId: rec.id, path: rec.storagePath, filename: rec.filename }, opts);
}
