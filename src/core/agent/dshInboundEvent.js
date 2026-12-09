/**
 * Record a deterministic inbound reply in the DSH run ledger.
 *
 * This covers transport-level events that must remain auditable even when the
 * model does not run: navigation, unsupported attachments, file uploads and
 * simulated channel messages.
 */
export async function recordDshInboundEvent({
  userid,
  tenantId = 'demo',
  scopeKey,
  source = 'wecom',
  chattype = 'single',
  chatid = '',
  messageId = null,
  requestKey,
  text,
  response,
  kind,
  attachment = null,
  onError,
} = {}) {
  try {
    const {
      dshSelectedForActor,
      recordDeterministicDshTurn,
    } = await import('./dshEngine.js');
    const actor = { userid, tenantId };
    if (!dshSelectedForActor(actor)) return null;
    return recordDeterministicDshTurn({
      input: {
        requestKey,
        scopeKey: scopeKey || `${chattype}:${chatid || userid}:${userid}`,
        actor,
        text,
        source,
        channel: { type: chattype, id: chatid || userid },
        messageId,
        metadata: attachment ? { attachment } : undefined,
      },
      response: typeof response === 'string'
        ? {
          kind: 'answer',
          title: kind === 'attachment' ? '附件处理' : '消息处理',
          summary: response,
          status: 'ok',
        }
        : response,
      traceId: requestKey,
      kind,
    });
  } catch (error) {
    if (typeof onError === 'function') onError(error);
    return null;
  }
}
