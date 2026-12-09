import { createHash } from 'node:crypto';

import { ensureCollab } from '../collab/schema.js';
import { getIntakeView } from '../collab/opportunityIntake.js';

const DSH_INTAKE_TARGET_TYPE = 'opportunity_intake';
const ACTIVE_STATUSES = Object.freeze([
  'COLLECTING',
  'READY',
  'PENDING_CONFIRM',
  'CONFIRMED',
  'EXECUTING',
  'PARTIAL',
  'UNKNOWN',
  'FAILED',
]);

function text(value, maxLength = 2000) {
  return String(value == null ? '' : value).trim().slice(0, maxLength);
}

function numberOrNull(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function stableHash(value) {
  return createHash('sha256')
    .update(JSON.stringify(value))
    .digest('hex');
}

function draftContent(view, missing, pending) {
  return {
    customer: text(view?.customer, 240),
    contact: text(view?.contact, 240),
    name: text(view?.name, 320),
    businessType: text(view?.businessType, 120),
    amountYuan: numberOrNull(view?.amountYuan),
    requirement: text(view?.requirement, 1200),
    nextStep: text(view?.nextStep, 600),
    closeDate: text(view?.closeDate, 80),
    missing: Array.isArray(missing)
      ? missing.map((item) => text(item, 160)).filter(Boolean).slice(0, 20)
      : [],
    pending: pending === true,
  };
}

function migrateExpiredDrafts({
  db,
  actor,
  scope,
  tenant,
  now,
}) {
  try {
    db.exec('BEGIN IMMEDIATE');
    const rows = db.prepare(
      `SELECT id,status,revision
         FROM change_drafts
        WHERE initiator_userid=? AND channel_type='dsh' AND channel_id=?
          AND target_type=? AND tenant=?
          AND status IN ('COLLECTING','READY','PENDING_CONFIRM')
          AND expires_at IS NOT NULL AND expires_at<=?`,
    ).all(actor, scope, DSH_INTAKE_TARGET_TYPE, tenant, now);
    const hasPresentations = Boolean(db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='dsh_intake_presentations' LIMIT 1",
    ).get());
    for (const row of rows) {
      const changed = db.prepare(
        `UPDATE change_drafts
            SET status='EXPIRED',updated_at=?
          WHERE id=? AND status=? AND revision=?`,
      ).run(now, row.id, row.status, row.revision);
      if (changed.changes !== 1) continue;
      db.prepare(
        "UPDATE change_confirm_tasks SET status='EXPIRED' WHERE draft_id=? AND status='PENDING'",
      ).run(row.id);
      if (hasPresentations) {
        db.prepare(
          `UPDATE dsh_intake_presentations
              SET status='SUPERSEDED',updated_at=?
            WHERE tenant=? AND actor_userid=? AND scope_key=? AND draft_id=?
              AND status IN ('PREPARED','PRESENTED')`,
        ).run(now, tenant, actor, scope, row.id);
      }
    }
    db.exec('COMMIT');
  } catch {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
  }
}

/**
 * Return only active opportunity drafts owned by the exact actor and DSH
 * conversation scope. This state is injected into the model context so a
 * worker restart or a later-day turn can resume the authoritative draft
 * instead of reconstructing it from chat history.
 */
export function activeDraftsForContext({
  actorUserId,
  tenantId = 'demo',
  scopeKey,
  limit = 3,
} = {}) {
  const actor = text(actorUserId, 200);
  const scope = text(scopeKey, 512);
  const tenant = text(tenantId || 'demo', 100) || 'demo';
  if (!actor || !scope) return [];
  const boundedLimit = Math.min(5, Math.max(1, Math.floor(Number(limit) || 3)));
  try {
    const db = ensureCollab();
    const now = new Date().toISOString();
    migrateExpiredDrafts({
      db,
      actor,
      scope,
      tenant,
      now,
    });
    const placeholders = ACTIVE_STATUSES.map(() => '?').join(',');
    const rows = db.prepare(
      `SELECT id,revision,status,updated_at,created_at
         FROM change_drafts
        WHERE initiator_userid=? AND channel_type='dsh' AND channel_id=?
          AND target_type=? AND tenant=?
          AND status IN (${placeholders})
          AND (
            status NOT IN ('COLLECTING','READY','PENDING_CONFIRM')
            OR expires_at IS NULL
            OR expires_at>?
          )
        ORDER BY updated_at DESC
        LIMIT ?`,
    ).all(
      actor,
      scope,
      DSH_INTAKE_TARGET_TYPE,
      tenant,
      ...ACTIVE_STATUSES,
      now,
      boundedLimit,
    );
    const drafts = [];
    for (const row of rows) {
      const current = getIntakeView(row.id);
      if (!current?.ok) continue;
      const content = draftContent(current.view, current.missing, current.pending);
      drafts.push({
        draftId: text(row.id, 200),
        revision: Number(current.revision ?? row.revision),
        status: text(current.draftStatus ?? row.status, 80),
        updatedAt: text(row.updated_at, 80),
        contentHash: stableHash({
          revision: Number(current.revision ?? row.revision),
          content,
        }),
        view: content,
      });
    }
    return drafts;
  } catch {
    return [];
  }
}
