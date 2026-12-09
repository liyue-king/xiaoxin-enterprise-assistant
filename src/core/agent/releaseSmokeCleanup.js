import { ensureAgentSchema } from './store.js';
import { ensureCollab } from '../collab/schema.js';
import { ensureCrmSchema } from '../crm.js';

const RUN_ID_RE = /^\d{17}_[a-f0-9]{8}$/;
const RECORD_ID_RE = /^[A-Za-z0-9_-]{1,96}$/;

function normalizedIds(values, limit) {
  if (values == null) return [];
  if (!Array.isArray(values) || values.length > limit) {
    throw Object.assign(new Error('INVALID_RELEASE_SMOKE_IDS'), { code: 'INVALID_RELEASE_SMOKE_IDS' });
  }
  const ids = [...new Set(values.map((value) => String(value || '').trim()).filter(Boolean))];
  if (ids.some((id) => !RECORD_ID_RE.test(id))) {
    throw Object.assign(new Error('INVALID_RELEASE_SMOKE_IDS'), { code: 'INVALID_RELEASE_SMOKE_IDS' });
  }
  return ids;
}

function placeholders(values) {
  return values.map(() => '?').join(',');
}

export function releaseSmokeScope(runId, actorUserId) {
  const normalizedRunId = String(runId || '').trim();
  if (!RUN_ID_RE.test(normalizedRunId)) {
    throw Object.assign(new Error('INVALID_RELEASE_SMOKE_RUN_ID'), { code: 'INVALID_RELEASE_SMOKE_RUN_ID' });
  }
  const chatId = `release-smoke-${normalizedRunId}`;
  return {
    runId: normalizedRunId,
    prefix: `ZZ_BOT_RELEASE_${normalizedRunId}`,
    chatId,
    scopeKey: `single:${chatId}:${String(actorUserId || '')}`,
  };
}

/**
 * Remove only the local records owned by one release-smoke run.
 *
 * The HTTP caller must first validate admin identity, release profile and
 * build hash. Twenty objects are selected by the caller from the matching
 * ZZ_BOT_RELEASE prefix and passed here only after that selection.
 */
export function cleanupReleaseSmokeState({
  runId,
  actorUserId,
  opportunityIds,
  companyIds,
}) {
  const scope = releaseSmokeScope(runId, actorUserId);
  const actor = String(actorUserId || '').trim();
  if (!actor) {
    throw Object.assign(new Error('MISSING_RELEASE_SMOKE_ACTOR'), { code: 'MISSING_RELEASE_SMOKE_ACTOR' });
  }

  const requestedOpportunityIds = normalizedIds(opportunityIds, 100);
  const requestedCompanyIds = normalizedIds(companyIds, 100);
  const db = ensureCollab();
  ensureCrmSchema();
  ensureAgentSchema();
  const deleted = {};

  db.exec('BEGIN IMMEDIATE');
  try {
    const scopedDrafts = db.prepare(
      `SELECT id, target_type, target_id
         FROM change_drafts
        WHERE channel_id=? AND initiator_userid=?`,
    ).all(scope.chatId, actor);
    for (const draft of scopedDrafts) {
      if (draft.target_type === 'opportunity') requestedOpportunityIds.push(String(draft.target_id || ''));
      if (draft.target_type === 'customer') requestedCompanyIds.push(String(draft.target_id || ''));
    }

    const opportunityCandidates = [...new Set(requestedOpportunityIds.filter(Boolean))];
    const profileRows = opportunityCandidates.length
      ? db.prepare(
        `SELECT local_id, twenty_id
           FROM opportunity_profiles
          WHERE local_id IN (${placeholders(opportunityCandidates)})
             OR twenty_id IN (${placeholders(opportunityCandidates)})`,
      ).all(...opportunityCandidates, ...opportunityCandidates)
      : [];
    const opportunityIdsToDelete = new Set(opportunityCandidates);
    for (const row of profileRows) {
      if (row.local_id) opportunityIdsToDelete.add(String(row.local_id));
      if (row.twenty_id) opportunityIdsToDelete.add(String(row.twenty_id));
    }

    const relatedDraftRows = opportunityIdsToDelete.size || requestedCompanyIds.length
      ? db.prepare(
        `SELECT id, target_type, target_id
           FROM change_drafts
          WHERE target_id IN (${placeholders([
            ...opportunityIdsToDelete,
            ...requestedCompanyIds,
          ])})`,
      ).all(...opportunityIdsToDelete, ...requestedCompanyIds)
      : [];
    const draftIds = new Set([
      ...scopedDrafts.map((row) => String(row.id)),
      ...relatedDraftRows.map((row) => String(row.id)),
    ]);

    const drafts = () => [...draftIds];
    if (draftIds.size) {
      const ids = drafts();
      const marks = placeholders(ids);
      deleted.change_confirm_tasks = Number(
        db.prepare(`DELETE FROM change_confirm_tasks WHERE draft_id IN (${marks})`).run(...ids).changes,
      );
      deleted.change_draft_items = Number(
        db.prepare(`DELETE FROM change_draft_items WHERE draft_id IN (${marks})`).run(...ids).changes,
      );
      deleted.change_drafts = Number(
        db.prepare(`DELETE FROM change_drafts WHERE id IN (${marks})`).run(...ids).changes,
      );
    }

    deleted.agent_executions = Number(db.prepare(
      'DELETE FROM agent_executions WHERE scope_key=? AND actor_user_id=?',
    ).run(scope.scopeKey, actor).changes);
    deleted.agent_confirmations = Number(db.prepare(
      'DELETE FROM agent_confirmations WHERE scope_key=? AND actor_user_id=?',
    ).run(scope.scopeKey, actor).changes);
    deleted.agent_turns = Number(db.prepare(
      'DELETE FROM agent_turns WHERE scope_key=? AND actor_user_id=?',
    ).run(scope.scopeKey, actor).changes);
    deleted.agent_messages = Number(db.prepare(
      'DELETE FROM agent_messages WHERE scope_key=? AND actor_user_id=?',
    ).run(scope.scopeKey, actor).changes);
    deleted.agent_sessions = Number(db.prepare(
      'DELETE FROM agent_sessions WHERE scope_key=? AND actor_user_id=?',
    ).run(scope.scopeKey, actor).changes);
    deleted.agent_tasks = Number(db.prepare(
      'DELETE FROM agent_tasks WHERE scope_key=? AND actor_user_id=?',
    ).run(scope.scopeKey, actor).changes);

    const allIds = [...new Set([...opportunityIdsToDelete, ...requestedCompanyIds])];
    if (allIds.length) {
      const marks = placeholders(allIds);
      const removeByTarget = (table, column = 'opportunity_id') => {
        try {
          deleted[table] = Number(db.prepare(
            `DELETE FROM ${table} WHERE ${column} IN (${marks})`,
          ).run(...allIds).changes);
        } catch (error) {
          if (!/no such table/i.test(String(error?.message || error))) throw error;
        }
      };

      removeByTarget('crm_followups');
      removeByTarget('crm_opportunity_meta');
      removeByTarget('crm_stage_history');
      removeByTarget('crm_opp_meta');
      removeByTarget('crm_opp_meta_ext');
      removeByTarget('opportunity_members');
      removeByTarget('opportunity_extras');
      removeByTarget('opportunity_projects');
      removeByTarget('sales_lost_events');
      removeByTarget('sales_revive_events');
      removeByTarget('business_numbers', 'local_opportunity_id');

      deleted.actions = Number(
        db.prepare(`DELETE FROM actions WHERE target_id IN (${marks})`).run(...allIds).changes,
      );
      deleted.card_actions = Number(
        db.prepare(`DELETE FROM card_actions WHERE object_id IN (${marks})`).run(...allIds).changes,
      );
      deleted.opportunity_profiles = Number(
        db.prepare(
          `DELETE FROM opportunity_profiles
            WHERE local_id IN (${marks}) OR twenty_id IN (${marks})`,
        ).run(...allIds, ...allIds).changes,
      );
    }

    deleted.messages = Number(db.prepare(
      'DELETE FROM messages WHERE external_msg_id LIKE ?',
    ).run(`${scope.prefix}-%`).changes);
    // Smoke runs create outbox/notification rows too; leaving them behind makes
    // the release test data reappear in 确认中心/通知中心 after a deploy.
    try {
      deleted.notification_reads = Number(db.prepare(
        `DELETE FROM workspace_notification_reads
          WHERE notification_id IN (
            SELECT id FROM workspace_notifications
             WHERE outbox_id IN (SELECT id FROM outbox WHERE payload LIKE ?)
                OR payload_json LIKE ?
          )`,
      ).run(`%${scope.prefix}%`, `%${scope.prefix}%`).changes);
      deleted.workspace_notifications = Number(db.prepare(
        `DELETE FROM workspace_notifications
          WHERE outbox_id IN (SELECT id FROM outbox WHERE payload LIKE ?)
             OR payload_json LIKE ?`,
      ).run(`%${scope.prefix}%`, `%${scope.prefix}%`).changes);
      deleted.outbox = Number(db.prepare(
        'DELETE FROM outbox WHERE payload LIKE ?',
      ).run(`%${scope.prefix}%`).changes);
    } catch (error) {
      if (!/no such table/i.test(String(error?.message || error))) throw error;
    }
    try {
      deleted.project_number_confirmations = Number(db.prepare(
        'DELETE FROM project_number_confirmations WHERE actor_user_id=? AND substr(request_id,1,?)=?',
      ).run(actor, scope.prefix.length, scope.prefix).changes);
      deleted.project_number_registrations = Number(db.prepare(
        'DELETE FROM project_number_registrations WHERE actor_user_id=? AND substr(name,1,?)=?',
      ).run(actor, scope.prefix.length, scope.prefix).changes);
    } catch (error) {
      if (!/no such table/i.test(String(error?.message || error))) throw error;
    }
    try {
      deleted.seen_msgids = Number(db.prepare(
        'DELETE FROM seen_msgids WHERE key LIKE ?',
      ).run(`%:${scope.prefix}-%`).changes);
    } catch (error) {
      if (!/no such table/i.test(String(error?.message || error))) throw error;
    }

    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* ignore rollback failure */ }
    throw error;
  }

  return {
    ok: true,
    runId: scope.runId,
    prefix: scope.prefix,
    chatId: scope.chatId,
    scopeKey: scope.scopeKey,
    deleted,
  };
}
