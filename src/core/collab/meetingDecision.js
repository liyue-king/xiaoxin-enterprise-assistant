import { ensureCollab } from './schema.js';

const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 20;
const SCAN_LIMIT = 2000;

function text(value, maxLength = 500) {
  return String(value ?? '').trim().slice(0, maxLength);
}

function globalUser(user) {
  return Number(user?.level || 0) >= 100
    || ['admin', 'partner'].includes(String(user?.roleCode || user?.role || ''));
}

function validDate(value) {
  if (!value) return null;
  const normalized = text(value, 40);
  return /^\d{4}-\d{2}-\d{2}$/.test(normalized)
    && !Number.isNaN(Date.parse(`${normalized}T00:00:00Z`))
    ? normalized
    : undefined;
}

function searchTokens(raw) {
  const stop = new Set([
    '一个', '一下', '上次', '这个', '那个', '会议', '早会', '纪要',
    '怎么', '什么', '哪些', '谁没', '完成', '负责', '决定', '结论',
  ]);
  return [...new Set(
    String(raw || '')
      .normalize('NFKC')
      .toLowerCase()
      .split(/[\s,，。；;：:、/\\|()[\]{}"'“”]+/)
      .map((item) => item.trim())
      .filter((item) => item.length >= 2 && !stop.has(item)),
  )].slice(0, 40);
}

function decisionSegments(rawText) {
  const pattern = /(?:决定|确定|结论|同意|通过|采用|否决|驳回|拍板|定了|统一)/;
  return String(rawText || '')
    .split(/[\n。；;]+/)
    .map((line) => line.trim())
    .filter((line) => line && pattern.test(line))
    .slice(0, 8);
}

function actionItemView(item) {
  return {
    id: text(item.id, 200),
    projectId: text(item.project_id, 240) || null,
    ownerName: text(item.owner_name, 200) || null,
    dueDate: text(item.due_date, 80) || null,
    status: text(item.status, 80) || null,
    text: text(item.text || item.evidence, 1200),
    evidence: text(item.evidence || item.text, 1200),
    taskId: text(item.task_id, 200) || null,
  };
}

function canAccessProject(collab, user, projectId) {
  if (globalUser(user)) return true;
  const project = text(projectId, 240);
  if (!project) return false;
  return Boolean(collab.prepare(`
    SELECT 1 AS allowed
    FROM project_members
    WHERE project_id=? AND userid=? AND active=1
    LIMIT 1
  `).get(project, text(user?.userid, 200)));
}

function ownAction(collab, user, item) {
  if (!collab || !user) return false;
  const ownerUserid = text(item.owner_userid, 200);
  return Boolean(ownerUserid)
    && ownerUserid === text(user.userid, 200);
}

function canReadFormalDecision(collab, user, decision, meeting) {
  if (globalUser(user)) return true;
  if (decision.project_id) return canAccessProject(collab, user, decision.project_id);
  return String(meeting?.organizer_userid || '') === String(user?.userid || '');
}

function formalDecisionView(collab, decision) {
  const actionItems = collab.prepare(`
    SELECT a.*
    FROM mtg_decision_action_items link
    JOIN mtg_action_items a ON a.id=link.action_item_id
    WHERE link.decision_id=?
    ORDER BY a.created_at,a.id
  `).all(decision.id);
  let sourceLocator = null;
  if (decision.source_locator_json) {
    try {
      sourceLocator = JSON.parse(decision.source_locator_json);
    } catch {
      sourceLocator = null;
    }
  }
  return {
    id: text(decision.id, 200),
    statement: text(decision.statement, 4000),
    sourceQuote: text(decision.source_quote, 4000),
    sourceLocator,
    projectId: text(decision.project_id, 240) || null,
    companyId: text(decision.company_id, 240) || null,
    status: text(decision.status, 40),
    confirmed: decision.status === 'CONFIRMED',
    effectiveAt: text(decision.effective_at, 80) || null,
    confirmedBy: text(decision.confirmed_by, 200) || null,
    confirmedAt: text(decision.confirmed_at, 80) || null,
    revision: Number(decision.revision || 0),
    actionItems: actionItems.slice(0, 12).map(actionItemView),
  };
}

export function findMeetingDecisionCandidates({
  user,
  params = {},
  collab = ensureCollab(),
  signal,
} = {}) {
  if (!user?.userid) {
    return {
      status: 'forbidden',
      ok: false,
      code: 'TOOL_FORBIDDEN',
      message: '当前员工无权使用该工具。',
    };
  }
  if (signal?.aborted) {
    return {
      status: 'cancelled',
      ok: false,
      code: 'TOOL_CANCELLED',
      message: '任务已取消。',
    };
  }

  const query = text(params.query, 500);
  const projectId = text(params.projectId, 240);
  const companyId = text(params.companyId, 240);
  const dateFrom = validDate(params.dateFrom);
  const dateTo = validDate(params.dateTo);
  if (dateFrom === undefined || dateTo === undefined) {
    return {
      status: 'failed',
      ok: false,
      code: 'TOOL_ARGUMENT_INVALID',
      message: 'dateFrom/dateTo 必须使用 YYYY-MM-DD。',
    };
  }
  if (projectId && !canAccessProject(collab, user, projectId)) {
    return {
      status: 'no_match',
      ok: false,
      code: 'TOOL_NO_MATCH',
      objectType: 'meeting_decision',
      message: '没有找到当前员工有权查看的会议纪要。',
      items: [],
      total: 0,
    };
  }
  const requestedLimit = Number(params.limit);
  const limit = Number.isInteger(requestedLimit)
    ? Math.min(MAX_LIMIT, Math.max(1, requestedLimit))
    : DEFAULT_LIMIT;
  const terms = searchTokens(
    [query, projectId, companyId].filter(Boolean).join(' '),
  );
  const meetings = collab.prepare(`
    SELECT *
    FROM mtg_meetings
    WHERE (? IS NULL OR biz_date>=?)
      AND (? IS NULL OR biz_date<=?)
    ORDER BY COALESCE(biz_date, created_at) DESC, created_at DESC
    LIMIT ?
  `).all(dateFrom, dateFrom, dateTo, dateTo, SCAN_LIMIT);

  const items = [];
  for (const meeting of meetings) {
    if (signal?.aborted) {
      return {
        status: 'cancelled',
        ok: false,
        code: 'TOOL_CANCELLED',
        message: '任务已取消。',
      };
    }
    const actionItems = collab.prepare(
      'SELECT * FROM mtg_action_items WHERE meeting_id=? ORDER BY created_at,id',
    ).all(meeting.id);
    if (
      projectId
      && !actionItems.some((item) => String(item.project_id || '') === projectId)
    ) {
      continue;
    }

    const formalDecisions = collab.prepare(`
      SELECT *
      FROM mtg_decisions
      WHERE meeting_id=? AND status='CONFIRMED'
      ORDER BY COALESCE(effective_at,confirmed_at) DESC,created_at DESC
    `).all(meeting.id).filter((decision) => (
      canReadFormalDecision(collab, user, decision, meeting)
    ));
    const formalActionIds = new Set(formalDecisions.flatMap((decision) => (
      collab.prepare(
        'SELECT action_item_id FROM mtg_decision_action_items WHERE decision_id=?',
      ).all(decision.id).map((row) => String(row.action_item_id))
    )));
    const evidenceText = [
      meeting.raw_text,
      ...actionItems.map((item) => item.evidence || item.text),
      ...formalDecisions.flatMap((decision) => [
        decision.statement,
        decision.source_quote,
      ]),
    ].filter(Boolean).join('\n').toLowerCase();
    if (terms.length && !terms.some((term) => evidenceText.includes(term))) {
      continue;
    }

    const ownItems = actionItems.filter((item) => (
      ownAction(collab, user, item)
      && (
        !item.project_id
        || canAccessProject(collab, user, item.project_id)
      )
    ));
    const organizer = String(meeting.organizer_userid || '') === String(user.userid);
    const projectIds = [...new Set(
      actionItems.map((item) => text(item.project_id, 240)).filter(Boolean),
    )];
    // A project member of one linked project cannot receive the full meeting
    // text or action items from every other linked project. Full meeting access
    // is currently limited to global roles and organizers of projectless
    // meetings. Project-linked users receive only their own authorized action.
    const fullAccess = globalUser(user)
      || (organizer && projectIds.length === 0);
    if (!fullAccess && !ownItems.length && !formalDecisions.length) continue;

    const decisions = fullAccess ? decisionSegments(meeting.raw_text) : [];
    if (
      fullAccess
      && !decisions.length
      && !formalDecisions.length
      && !projectId
      && !/(?:行动项|谁没|完成|负责)/.test(query)
    ) {
      continue;
    }

    items.push({
      meetingId: text(meeting.id, 200),
      bizDate: text(meeting.biz_date, 40) || null,
      organizerName: text(meeting.organizer_name, 200) || null,
      accessScope: fullAccess
        ? 'FULL_MEETING'
        : (formalDecisions.length ? 'CONFIRMED_DECISION_AND_OWN_ACTION' : 'OWN_ACTION_ONLY'),
      confirmed: formalDecisions.length > 0,
      confirmedDecisions: formalDecisions.map((decision) => (
        formalDecisionView(collab, decision)
      )),
      evidence: decisions.slice(0, 4).map((line) => ({
        text: text(line, 1200),
        source: `会议纪要 ${text(meeting.id, 200)}`,
      })),
      actionItems: (fullAccess
        ? actionItems
        : actionItems.filter((item) => (
          ownItems.some((own) => String(own.id) === String(item.id))
          || formalActionIds.has(String(item.id))
        ))).slice(0, 12).map(actionItemView),
    });
    if (items.length >= limit) break;
  }

  if (!items.length) {
    return {
      status: 'no_match',
      ok: false,
      code: 'TOOL_NO_MATCH',
      objectType: 'meeting_decision',
      message: '没有找到当前员工有权查看、且带决定线索或本人行动项的会议纪要。',
      items: [],
      total: 0,
    };
  }
  const confirmedCount = items.reduce(
    (sum, item) => sum + Number(item.confirmedDecisions?.length || 0),
    0,
  );
  return {
    status: 'ok',
    ok: true,
    objectType: confirmedCount
      ? 'meeting_decisions_and_candidates'
      : 'meeting_decision_candidates',
    decisionCoverage: confirmedCount
      ? 'FORMAL_AND_CANDIDATE'
      : 'CANDIDATE_ONLY',
    confirmed: confirmedCount > 0,
    confirmedDecisionCount: confirmedCount,
    items,
    total: items.length,
    limitations: [
      ...(confirmedCount
        ? ['confirmedDecisions 中的 CONFIRMED 记录可作为正式决定使用，必须同时展示来源原话和生效时间。']
        : ['当前命中的会议没有已确认决定；evidence 只能称为“纪要原文/决定线索”。']),
      '普通项目成员可查看本人有项目权限的正式决定；整场纪要原文仍仅限全局岗位或无项目会议组织人。',
      '普通成员只能查看本人行动项及正式决定明确关联的行动项，不能借此看到其他会议原文。',
      '行动项归属只接受稳定员工 userid；仅填写姓名的存量事项不会按同名自动授权。',
      '行动项状态来自现有会议待办表，任务系统状态仍需按 taskId 核对。',
    ],
  };
}
