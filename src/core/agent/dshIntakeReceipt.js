import { ensureCollab } from '../collab/schema.js';

const REQUEST_TABLE = 'dsh_intake_tool_requests';
const OPERATION_TABLE = 'dsh_intake_tool_operations';
const PRESENTATION_TABLE = 'dsh_intake_presentations';

function parseJson(value, fallback = null) {
  if (value == null || value === '') return fallback;
  try {
    return JSON.parse(String(value));
  } catch {
    return fallback;
  }
}

function text(value, maxLength = 400) {
  return String(value == null ? '' : value).trim().slice(0, maxLength);
}

function idOrNull(value) {
  const id = text(value, 200);
  return /^[A-Za-z0-9_.:-]+$/.test(id) ? id : null;
}

function safeView(value) {
  const view = value && typeof value === 'object' ? value : {};
  return {
    customer: text(view.customer, 240),
    contact: text(view.contact, 240),
    name: text(view.name, 320),
    businessType: text(view.businessType, 120),
    amountYuan: Number.isFinite(Number(view.amountYuan)) ? Number(view.amountYuan) : null,
    requirement: text(view.requirement, 4000),
    nextStep: text(view.nextStep, 1200),
  };
}

function operationsFor(db, run, requestKey) {
  return db.prepare(
    `SELECT item_type,status,remote_id,error_code
       FROM ${OPERATION_TABLE}
      WHERE actor_userid=? AND scope_key=? AND request_key=?
      ORDER BY CASE item_type
        WHEN 'company' THEN 1 WHEN 'contact' THEN 2
        WHEN 'opportunity' THEN 3 WHEN 'link' THEN 4 ELSE 5 END`,
  ).all(
    String(run.actor_user_id || ''),
    String(run.scope_key || ''),
    requestKey,
  ).map((row) => ({
    type: text(row.item_type, 80),
    status: text(row.status, 80),
    remoteId: idOrNull(row.remote_id),
    errorCode: text(row.error_code, 120) || null,
  }));
}

/**
 * Build the deterministic completion card from the confirmation receipt.
 * Model-authored summaries cannot invent a number, object ID or success state.
 */
export function intakeReceiptForRun(run) {
  const runId = text(run?.id, 200);
  const actorUserId = text(run?.actor_user_id, 200);
  const scopeKey = text(run?.scope_key, 512);
  if (!runId || !actorUserId || !scopeKey) return null;
  try {
    const db = ensureCollab();
    let target = {};
    try {
      const metadata = JSON.parse(String(run.metadata_json || '{}'));
      target = metadata?.input?.confirmationTarget || {};
    } catch {
      target = {};
    }
    const draftId = text(target.draftId, 200);
    const expectedRevision = Number(target.expectedRevision);
    let presentation = null;
    if (draftId && Number.isInteger(expectedRevision)) {
      presentation = db.prepare(
        `SELECT presentation_id
           FROM ${PRESENTATION_TABLE}
          WHERE tenant=? AND actor_userid=? AND scope_key=?
            AND draft_id=? AND revision=?
          ORDER BY created_at DESC
          LIMIT 1`,
      ).get(
        text(target.tenantId, 100) || 'demo',
        actorUserId,
        scopeKey,
        draftId,
        expectedRevision,
      );
    }
    presentation ||= db.prepare(
      `SELECT presentation_id
         FROM ${PRESENTATION_TABLE}
        WHERE (
            confirmation_run_id=?
            OR (
              confirmation_run_id IS NULL
              AND run_id=?
            )
          )
          AND status IN ('CONSUMING','CONSUMED')
        ORDER BY created_at DESC
        LIMIT 1`,
    ).get(runId, runId);
    const presentationId = text(presentation?.presentation_id, 200);
    if (!presentationId) return null;
    const requestKey = `confirm:${presentationId}`;
    const row = db.prepare(
      `SELECT status,response_json
         FROM ${REQUEST_TABLE}
        WHERE actor_userid=? AND scope_key=? AND request_key=?`,
    ).get(actorUserId, scopeKey, requestKey);
    if (!row) return null;
    const response = parseJson(row.response_json, {});
    const operations = operationsFor(db, run, requestKey);
    const status = text(row.status, 80).toUpperCase();
    const remoteOpportunityId = operations.find(
      (operation) => operation.type === 'opportunity' && operation.remoteId,
    )?.remoteId;
    const common = {
      requestStatus: status,
      view: safeView(response.view),
      companyId: idOrNull(response.companyId),
      contactId: idOrNull(response.contactId || response.personId),
      localOpportunityId: idOrNull(response.opportunityId || response.targetId),
      opportunityId: idOrNull(response.twentyId || remoteOpportunityId),
      twentyId: idOrNull(response.twentyId || remoteOpportunityId),
      linkId: idOrNull(response.linkId),
      number: text(response.number, 80) || null,
      businessStatus: text(response.businessStatus, 80) || null,
      operations,
    };
    if (status === 'COMPLETED' && response.ok === true && response.status === 'ok') {
      return { ...common, outcome: 'completed' };
    }
    if (status === 'UNKNOWN' || response.status === 'unknown' || response.partialSuccess === true) {
      return { ...common, outcome: 'unknown', partialSuccess: response.partialSuccess === true };
    }
    if (status === 'COMPLETED' && operations.some((operation) => operation.status === 'SUCCEEDED')) {
      return { ...common, outcome: 'partial' };
    }
    return null;
  } catch {
    return null;
  }
}
