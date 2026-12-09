/**
 * Session-authenticated web assistant turn contract.
 *
 * The browser supplies a page-bound actor plus opaque conversation/message IDs.
 * The authenticated server session must match that actor before running the turn.
 */

const CONVERSATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,95}$/;
const MESSAGE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;
const CONFIRMATION_ID_RE = /^cfm-[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DSH_DRAFT_ID_RE = /^cd-[A-Za-z0-9_-]{3,196}$/;
const DSH_RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,199}$/;

function invalid(code, message) {
  return { ok: false, code, message };
}

function requestedActor(body) {
  if (!body || typeof body !== 'object') return '';
  if (body.actorUserId != null) return String(body.actorUserId).trim();
  if (body.actor_user_id != null) return String(body.actor_user_id).trim();
  if (body.userid != null) return String(body.userid).trim();
  return '';
}

export function buildWebAssistantScope({ actorUserId, conversationId }) {
  const actor = String(actorUserId || '').trim();
  if (!actor) return invalid('UNAUTHORIZED', '请先登录');

  const conversation = String(conversationId || '').trim();
  if (!CONVERSATION_ID_RE.test(conversation)) {
    return invalid('BAD_CONVERSATION_ID', '会话标识无效，请刷新页面后重试');
  }

  const channelId = `web:${actor}:${conversation}`;
  return {
    ok: true,
    actorUserId: actor,
    conversationId: conversation,
    channelId,
    scopeKey: `single:${channelId}:${actor}`,
  };
}

export function buildWebAssistantTurn({ actorUserId, body }) {
  const actor = String(actorUserId || '').trim();
  if (!actor) return invalid('UNAUTHORIZED', '请先登录');

  const spoofedActor = requestedActor(body);
  if (spoofedActor && spoofedActor !== actor) {
    return invalid('ACTOR_OVERRIDE_FORBIDDEN', '客户端不能指定其他用户');
  }

  const text = String(body?.text == null ? '' : body.text).trim();
  if (!text) return invalid('EMPTY', '内容为空');

  const scope = buildWebAssistantScope({
    actorUserId: actor,
    conversationId: body?.conversationId,
  });
  if (!scope.ok) return scope;

  const messageId = String(body?.messageId || '').trim();
  if (!MESSAGE_ID_RE.test(messageId)) {
    return invalid('BAD_MESSAGE_ID', '消息标识无效，请刷新页面后重试');
  }

  const confirmationId = String(body?.confirmationId || '').trim();
  const confirmationAction = String(body?.confirmationAction || '').trim();
  const dshDraftConfirmation = Boolean(
    confirmationId && DSH_DRAFT_ID_RE.test(confirmationId),
  );
  if (
    confirmationId
    && !CONFIRMATION_ID_RE.test(confirmationId)
    && !dshDraftConfirmation
  ) {
    return invalid('BAD_CONFIRMATION_ID', '确认单标识无效，请刷新页面后重试');
  }
  if (confirmationAction && !['confirm', 'cancel'].includes(confirmationAction)) {
    return invalid('BAD_CONFIRMATION_ACTION', '确认操作无效，请刷新页面后重试');
  }
  if (Boolean(confirmationId) !== Boolean(confirmationAction)) {
    return invalid('INCOMPLETE_CONFIRMATION_ACTION', '确认单和操作必须同时提交');
  }

  let confirmationTarget = null;
  if (dshDraftConfirmation) {
    const expectedRevision = Number(body?.confirmationRevision);
    const runId = String(body?.confirmationRunId || '').trim();
    if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
      return invalid(
        'BAD_CONFIRMATION_REVISION',
        '草稿版本无效，请刷新页面后重新查看草稿',
      );
    }
    if (!DSH_RUN_ID_RE.test(runId)) {
      return invalid(
        'BAD_CONFIRMATION_RUN',
        '草稿来源无效，请刷新页面后重新查看草稿',
      );
    }
    confirmationTarget = {
      draftId: confirmationId,
      expectedRevision,
      runId,
    };
  }

  const { channelId, scopeKey } = scope;
  const requestKey = `api:${actor}:${scopeKey}:${messageId}`;
  return {
    ok: true,
    text,
    conversationId: scope.conversationId,
    messageId,
    channelId,
    scopeKey,
    requestKey,
    confirmationId: confirmationId || null,
    confirmationAction: confirmationAction || null,
    confirmationTarget,
  };
}
