import { canAccessProject } from '../authz.js';
import { getDshRun } from '../agent/dshRunStore.js';
import { getArtifact, getImportById } from './fileImportStore.js';
import { ensureCollab } from './schema.js';
import { canSeeOpportunity } from './visibility.js';

const AGGREGATE_ARTIFACT_TYPES = new Set([
  '',
  'opportunity_list',
  'project_list',
  'funnel',
  'workspace_export',
]);

function forbidden() {
  return { ok: false, code: 'ARTIFACT_FORBIDDEN' };
}

function canReadProjectArtifact(actor, projectId) {
  const project = String(projectId || '').trim();
  if (!project) return false;
  const memberUserIds = ensureCollab().prepare(
    'SELECT userid FROM project_members WHERE project_id=? AND active=1',
  ).all(project)
    .map((row) => String(row.userid || ''))
    .filter(Boolean);
  return canAccessProject(actor, {
    id: project,
    ownerUserId: '',
    memberUserIds,
  });
}

function canReadOpportunityArtifact(actor, opportunityId) {
  const opportunity = String(opportunityId || '').trim();
  if (!opportunity) return false;
  return canSeeOpportunity(actor, { id: opportunity, localId: opportunity });
}

function canReadFileImportArtifact(actor, importId) {
  const record = getImportById(String(importId || '').trim());
  return Boolean(
    record
    && record.userid
    && String(record.userid) === String(actor?.userid || ''),
  );
}

function canReadAgentRunArtifact(actor, objectId) {
  const rawObjectId = String(objectId || '').trim();
  const separator = rawObjectId.indexOf(':');
  if (separator <= 0) return false;
  const run = getDshRun(rawObjectId.slice(0, separator));
  return Boolean(
    run
    && String(run.actor_user_id || '') === String(actor?.userid || ''),
  );
}

function canReadMeetingDecisionArtifact(actor, decisionId) {
  const id = String(decisionId || '').trim();
  if (!id) return false;
  const row = ensureCollab().prepare(`
    SELECT d.project_id, m.organizer_userid
    FROM mtg_decisions d
    LEFT JOIN mtg_meetings m ON m.id=d.meeting_id
    WHERE d.id=?
  `).get(id);
  if (!row) return false;
  if (String(row.organizer_userid || '') === String(actor?.userid || '')) {
    return true;
  }
  if (row.project_id) {
    return canReadProjectArtifact(actor, row.project_id);
  }
  return false;
}

function canReadArtifactObject(actor, artifact) {
  const objectType = String(artifact.objectType || '').trim();
  const objectId = String(artifact.objectId || '').trim();

  if (AGGREGATE_ARTIFACT_TYPES.has(objectType)) {
    return true;
  }
  if (objectType === 'project') {
    return canReadProjectArtifact(actor, objectId);
  }
  if (objectType === 'opportunity') {
    return canReadOpportunityArtifact(actor, objectId);
  }
  if (objectType === 'file_import') {
    return canReadFileImportArtifact(actor, objectId);
  }
  if (objectType === 'agent_run') {
    return canReadAgentRunArtifact(actor, objectId);
  }
  if (objectType === 'meeting_decision') {
    return canReadMeetingDecisionArtifact(actor, objectId);
  }
  return false;
}

/**
 * Re-evaluate artifact ownership and its current object ACL on every read.
 * The returned record is internal and still contains storagePath.
 */
export function authorizeArtifactRead(actor, artifactId) {
  const actorUserid = String(actor?.userid || '').trim();
  if (!actorUserid) return forbidden();

  const artifact = getArtifact(String(artifactId || '').trim());
  if (!artifact) return forbidden();

  const ownerUserid = String(artifact.ownerUserid || '').trim();
  if (!ownerUserid || ownerUserid !== actorUserid) return forbidden();

  try {
    if (!canReadArtifactObject(actor, artifact)) return forbidden();
  } catch {
    return forbidden();
  }
  return { ok: true, artifact };
}

export function artifactMetadata(artifact) {
  return {
    id: String(artifact?.id || ''),
    kind: String(artifact?.kind || ''),
    filename: String(artifact?.filename || ''),
    mime: String(artifact?.mime || 'application/octet-stream'),
    size: Math.max(0, Number(artifact?.size) || 0),
    createdAt: String(artifact?.createdAt || ''),
  };
}

