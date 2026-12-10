/**
 * 协作库 schema（V4 §16.3/§16.4）：任务工作台、延期、动作、通知 outbox、方案审批。
 * 复用 conv.db（同一 SQLite 文件）。每次调用 ensure() 幂等建表。
 */
import { rmSync } from 'node:fs';
import { execWithBusyRetry, getDb, nowSql } from '../conv/db.js';

let ensured = false;
export function ensureCollab() {
  if (ensured) return getDb();
  const db = getDb();
  execWithBusyRetry(db, `
    -- 任务协作记录：状态机以本表为权威（Twenty task.status 为粗投影）
    CREATE TABLE IF NOT EXISTS task_work (
      task_id TEXT PRIMARY KEY,
      project_id TEXT,
      project_number TEXT,
      title TEXT,
      assignee_user_id TEXT,
      assignee_name TEXT,
      creator_user_id TEXT,
      status TEXT NOT NULL DEFAULT 'TODO',   -- TODO待接单 | IN_PROGRESS进行中 | BLOCKED阻塞 | IN_REVIEW待验收 | DONE已完成 | CANCELLED已取消
      due_at TEXT,
      deliverable TEXT,                       -- 交付要求
      reviewer_user_id TEXT,
      evidence TEXT,                          -- 最近提交证据(JSON)
      blocked_reason TEXT,
      task_category TEXT NOT NULL DEFAULT 'presales', -- 受控类型：presales 售前 | implementation 实施
      revision INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS task_history (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      action TEXT NOT NULL,       -- accept|progress|block|submit|approve|reject|extend|close
      actor TEXT,
      from_status TEXT,
      to_status TEXT,
      detail TEXT,
      at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS extensions (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      requester TEXT,
      reason TEXT NOT NULL,
      old_due TEXT,
      new_due TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING', -- PENDING | APPROVED | REJECTED
      approver TEXT,
      decided_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS actions (
      id TEXT PRIMARY KEY,            -- 动作幂等键
      actor TEXT,
      type TEXT,
      target_id TEXT,
      payload TEXT,
      status TEXT NOT NULL DEFAULT 'DONE', -- DONE | PARTIAL | FAILED | UNKNOWN
      result TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS outbox (
      id TEXT PRIMARY KEY,
      event TEXT NOT NULL,
      recipient_user_id TEXT,
      payload TEXT,
      status TEXT NOT NULL DEFAULT 'PENDING', -- PENDING | SENT | FAILED
      attempts INTEGER NOT NULL DEFAULT 0,
      dedupe_key TEXT,
      created_at TEXT NOT NULL,
      sent_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_outbox_dedupe ON outbox(dedupe_key) WHERE dedupe_key IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_tw_assignee ON task_work(assignee_user_id, status);

    -- 客户档案及拜访（V2 说明 §3）
    CREATE TABLE IF NOT EXISTS cust_customers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      owner_userid TEXT,
      status TEXT NOT NULL DEFAULT 'ACTIVE',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_cust_owner ON cust_customers(owner_userid);

    CREATE TABLE IF NOT EXISTS cust_entities (
      id TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL,
      full_name TEXT NOT NULL,
      credit_code TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_entity_customer ON cust_entities(customer_id);

    CREATE TABLE IF NOT EXISTS cust_contacts (
      id TEXT PRIMARY KEY,
      entity_id TEXT NOT NULL,
      name TEXT NOT NULL,
      title TEXT,
      phone TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_contact_entity ON cust_contacts(entity_id);

    CREATE TABLE IF NOT EXISTS cust_visits (
      id TEXT PRIMARY KEY,
      request_id TEXT,
      entity_id TEXT NOT NULL,
      project_id TEXT,
      visited_at TEXT NOT NULL,
      handler_userid TEXT,
      handler_name TEXT,
      summary TEXT,
      next_action TEXT,
      created_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_visit_request ON cust_visits(request_id) WHERE request_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_visit_entity ON cust_visits(entity_id, visited_at);

    CREATE TABLE IF NOT EXISTS cust_visit_contacts (
      visit_id TEXT NOT NULL,
      contact_id TEXT NOT NULL,
      PRIMARY KEY (visit_id, contact_id)
    );

    -- 抬头 ↔ 项目关联（V2 §3 客户档案：按抬头展示项目；totals.projects 真实统计去重项目数）
    -- 项目主档在 Twenty；本表只存本地抬头到远端项目的映射，不虚构自动匹配（由迁移/映射阶段写入）
    CREATE TABLE IF NOT EXISTS cust_entity_projects (
      id TEXT PRIMARY KEY,
      entity_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      project_number TEXT,
      project_name TEXT,
      linked_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_entity_project ON cust_entity_projects(entity_id, project_id);
    CREATE INDEX IF NOT EXISTS idx_entity_project_entity ON cust_entity_projects(entity_id);

    -- 商机阶段历史 + 商业漏斗补充字段（V2 说明 §6 商业漏斗统计）
    -- 商机主档在 Twenty；本表只存本系统权威的阶段流转轨迹与补充字段（创建业务日期/归属客户/缺金额）。
    CREATE TABLE IF NOT EXISTS crm_stage_history (
      id TEXT PRIMARY KEY,
      opportunity_id TEXT NOT NULL,
      from_stage TEXT,                          -- 可空（首次进入漏斗）
      to_stage TEXT NOT NULL,
      changed_at TEXT NOT NULL,
      actor_userid TEXT,
      actor_name TEXT,
      action_id TEXT,                           -- 可空，关联动作幂等键
      note TEXT                                 -- 可空
    );
    CREATE INDEX IF NOT EXISTS idx_stage_hist_opp ON crm_stage_history(opportunity_id, changed_at);

    CREATE TABLE IF NOT EXISTS crm_opp_meta (
      opportunity_id TEXT PRIMARY KEY,
      customer_id TEXT,                         -- 可空，关联 cust_customers
      amount_fen INTEGER,                       -- 可空；用于缺金额统计
      currency TEXT DEFAULT 'CNY',
      created_business_date TEXT                -- 可空；商机创建业务日期（批次转化分母）
    );
    CREATE INDEX IF NOT EXISTS idx_opp_meta_customer ON crm_opp_meta(customer_id);

    -- 销售分析：丢单事件（不可覆盖，每次丢单一条）+ 回捞事件（V2 §5 丢单复盘/回捞）
    CREATE TABLE IF NOT EXISTS sales_lost_events (
      id TEXT PRIMARY KEY,
      opportunity_id TEXT NOT NULL,
      reason TEXT,                              -- PRICE|COMPETITOR|BUDGET|DEMAND_GONE|SHELVED|NO_CONTACT|OTHER
      note TEXT,
      lost_date TEXT,                           -- 丢单业务日期（YYYY-MM-DD）
      amount_fen INTEGER,                       -- 丢单时商机金额快照（分）
      from_stage TEXT,                          -- 丢单前的阶段
      created_at TEXT NOT NULL,
      created_by TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_lost_opp ON sales_lost_events(opportunity_id, created_at);

    CREATE TABLE IF NOT EXISTS sales_revive_events (
      id TEXT PRIMARY KEY,
      opportunity_id TEXT NOT NULL,
      lost_event_id TEXT,                       -- 关联被回捞的丢单事件
      revive_date TEXT,                         -- 回捞业务日期
      restore_stage TEXT,                       -- 回到的阶段（默认配置跟进阶段 QUALIFIED）
      note TEXT,
      created_at TEXT NOT NULL,
      created_by TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_revive_opp ON sales_revive_events(opportunity_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_revive_lost ON sales_revive_events(lost_event_id);

    -- 早会纪要 → 行动项 → 个人待办（V2 说明 §5）
    CREATE TABLE IF NOT EXISTS mtg_meetings (
      id TEXT PRIMARY KEY,
      biz_date TEXT,
      organizer_userid TEXT,
      organizer_name TEXT,
      recorder_userid TEXT NOT NULL DEFAULT '',
      confirm_userids_json TEXT NOT NULL DEFAULT '[]',
      source TEXT NOT NULL DEFAULT 'wecom_forward',
      raw_text TEXT,
      fingerprint TEXT NOT NULL,                 -- 规范化正文指纹，用于重复转发识别
      status TEXT NOT NULL DEFAULT 'PARSED',
      created_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_meeting_fp ON mtg_meetings(fingerprint);

    CREATE TABLE IF NOT EXISTS mtg_action_items (
      id TEXT PRIMARY KEY,
      meeting_id TEXT NOT NULL,
      text TEXT NOT NULL,                        -- 事项原文
      owner_userid TEXT,                         -- 可空
      owner_name TEXT,                           -- 可空
      due_date TEXT,                             -- 可空
      project_id TEXT,                           -- 可空
      evidence TEXT,                             -- 支持该事项的原文片段
      task_category TEXT NOT NULL DEFAULT 'presales', -- 受控类型：presales 售前 | implementation 实施
      status TEXT NOT NULL DEFAULT 'PENDING_ASSIGN',
        -- PENDING_ASSIGN待澄清 | ASSIGNED已分派 | LINKED已关联已有任务 | CREATED已创建任务 | FAILED失败可重试
      task_id TEXT,                              -- 可空，关联任务 id
      reason TEXT,                               -- 歧义/待补原因
      norm_key TEXT,                             -- meeting_id + 原文规范化，用于项级幂等
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_action_meeting ON mtg_action_items(meeting_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_action_dedup ON mtg_action_items(meeting_id, norm_key);
    CREATE INDEX IF NOT EXISTS idx_action_owner ON mtg_action_items(owner_userid, status);

    -- 正式会议决定。候选内容可来自模型/纪要，但只有主持人、记录人或
    -- 全局管理岗位确认后才可作为企业事实对外使用。
    CREATE TABLE IF NOT EXISTS mtg_decisions (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL DEFAULT 'demo',
      meeting_id TEXT NOT NULL,
      project_id TEXT,
      company_id TEXT,
      statement TEXT NOT NULL,
      source_quote TEXT NOT NULL,
      source_locator_json TEXT,
      status TEXT NOT NULL DEFAULT 'PROPOSED',
        -- PROPOSED | CONFIRMED | SUPERSEDED | VOIDED
      supersedes_decision_id TEXT,
      effective_at TEXT,
      confirmed_by TEXT,
      confirmed_at TEXT,
      voided_by TEXT,
      voided_at TEXT,
      void_reason TEXT,
      created_by TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_decision_meeting
      ON mtg_decisions(meeting_id, status, effective_at);
    CREATE INDEX IF NOT EXISTS idx_decision_project
      ON mtg_decisions(project_id, status, effective_at);
    CREATE INDEX IF NOT EXISTS idx_decision_company
      ON mtg_decisions(company_id, status, effective_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_decision_once_supersede
      ON mtg_decisions(supersedes_decision_id)
      WHERE supersedes_decision_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS mtg_decision_action_items (
      decision_id TEXT NOT NULL,
      action_item_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (decision_id, action_item_id)
    );
    CREATE INDEX IF NOT EXISTS idx_decision_action_item
      ON mtg_decision_action_items(action_item_id);

    -- 变更草稿与确认协议（V 详细实施方案 §4）
    -- 草稿主表：一条「变更草稿」= 一组字段差异 + 目标对象 + 版本锁 + 状态机
    CREATE TABLE IF NOT EXISTS change_drafts (
      id TEXT PRIMARY KEY,
      tenant TEXT NOT NULL DEFAULT 'demo',
      channel_type TEXT NOT NULL DEFAULT 'group',   -- group | single | web
      channel_id TEXT,
      initiator_userid TEXT,
      initiator_name TEXT,
      source_ids TEXT,                              -- JSON 原始消息/来源 id 数组
      target_type TEXT NOT NULL,                    -- opportunity | project | task | ...
      target_id TEXT NOT NULL,
      expected_version TEXT,                        -- 目标对象乐观锁基线版本
      status TEXT NOT NULL DEFAULT 'COLLECTING',
        -- COLLECTING|READY|PENDING_CONFIRM|CONFIRMED|EXECUTING|SUCCEEDED
        -- 分支：REJECTED|CANCELLED|EXPIRED|PARTIAL|UNKNOWN|FAILED
      revision INTEGER NOT NULL DEFAULT 0,
      payload_hash TEXT NOT NULL,
      expires_at TEXT,
      request_id TEXT,                              -- 最近一次关键请求幂等键
      result_refs TEXT,                             -- JSON 执行回填结果引用
      visibility_scope TEXT,                         -- JSON 可见性/字段裁剪范围
      reject_reason TEXT,
      confirm_no_seq INTEGER NOT NULL DEFAULT 0,    -- 确认任务编号自增
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_draft_channel ON change_drafts(channel_type, channel_id, status);
    CREATE INDEX IF NOT EXISTS idx_draft_target ON change_drafts(target_type, target_id);
    CREATE INDEX IF NOT EXISTS idx_draft_initiator ON change_drafts(initiator_userid, status);

    -- 建草稿幂等请求：request_id 是主键；同一请求只允许绑定一个草稿。
    CREATE TABLE IF NOT EXISTS change_draft_create_requests (
      request_id TEXT PRIMARY KEY,
      initiator_userid TEXT,
      target_type TEXT NOT NULL,
      target_id TEXT NOT NULL,
      draft_id TEXT NOT NULL UNIQUE,
      payload_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_draft_create_target
      ON change_draft_create_requests(target_type, target_id);

    -- 草稿字段差异项：每个字段一行，记录旧值/新值/证据/动作类型/执行状态
    CREATE TABLE IF NOT EXISTS change_draft_items (
      id TEXT PRIMARY KEY,
      draft_id TEXT NOT NULL,
      field TEXT NOT NULL,
      old_value TEXT,
      new_value TEXT,
      evidence TEXT,
      op TEXT,                                      -- 动作类型（映射 canDoAction 键）
      exec_status TEXT NOT NULL DEFAULT 'PENDING',  -- PENDING|DONE|FAILED|UNKNOWN
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_draft_item_draft ON change_draft_items(draft_id);

    -- 确认任务：谁（角色/人）在哪个范围（items）上确认；版本变化则失效重建
    CREATE TABLE IF NOT EXISTS change_confirm_tasks (
      id TEXT PRIMARY KEY,
      draft_id TEXT NOT NULL,
      confirm_no TEXT,                              -- 人类可读编号 Dxxx
      required_role TEXT,
      required_userid TEXT,                         -- 可空
      scope TEXT,                                   -- JSON 覆盖的 items id
      status TEXT NOT NULL DEFAULT 'PENDING',       -- PENDING|DONE|REJECTED|EXPIRED
      decided_by TEXT,
      decided_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_confirm_draft ON change_confirm_tasks(draft_id, status);
    CREATE INDEX IF NOT EXISTS idx_confirm_user ON change_confirm_tasks(required_userid, status);

    -- 商机 → 项目 双向关联（细则 §2/§6/§9/§13：商机转项目 P0）
    -- 项目主档在 Twenty（自带 sourceOpportunityId 若可写）；本表存本地权威映射，
    -- 保证幂等（同一商机只转一次）与双向查询（机会→项目 / 项目→机会）。
    CREATE TABLE IF NOT EXISTS opportunity_projects (
      opportunity_id TEXT NOT NULL,          -- 商机 id（唯一，保证幂等）
      project_id TEXT NOT NULL,              -- Twenty 项目 id
      project_number TEXT,                   -- 项目编号（回读）
      created_at TEXT NOT NULL,
      created_by TEXT,                        -- 操作人 userid（可空）
      PRIMARY KEY (opportunity_id)
    );
    CREATE INDEX IF NOT EXISTS idx_opp_project_project ON opportunity_projects(project_id);

    -- ============================================================
    -- 七位编号发号 + 商机档案/人员 + 分配规则 + 项目成员（任务书 §3/§4/§7）
    -- 编号格式 CC+YY+NNN，字符串保存、保留前导零；流水按 类别码+完整公历年 独立递增。
    -- ============================================================
    -- 序列：每 (category_code, full_year) 一条，last_seq 为已分配最大流水
    CREATE TABLE IF NOT EXISTS number_sequences (
      category_code TEXT NOT NULL,
      full_year INTEGER NOT NULL,
      last_seq INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (category_code, full_year)
    );
    -- 发号台账：number 全局唯一；request_id 幂等键唯一；local_opportunity_id 唯一
    CREATE TABLE IF NOT EXISTS business_numbers (
      number TEXT UNIQUE NOT NULL,
      project_number TEXT,
      category_code TEXT,
      full_year INTEGER,
      seq INTEGER,
      request_id TEXT UNIQUE NOT NULL,
      local_opportunity_id TEXT UNIQUE,
      status TEXT NOT NULL,
      remote_create_state TEXT NOT NULL DEFAULT 'PENDING',
      twenty_id TEXT,
      profile_state TEXT NOT NULL DEFAULT 'PENDING',
      ext_state TEXT NOT NULL DEFAULT 'PENDING',
      members_state TEXT NOT NULL DEFAULT 'PENDING',
      created_at TEXT
    );
    -- 商机本地档案：编号/类别快照/人员/状态；与 Twenty 通过 twenty_id 映射
    CREATE TABLE IF NOT EXISTS opportunity_profiles (
      local_id TEXT PRIMARY KEY,
      twenty_id TEXT UNIQUE,
      number TEXT UNIQUE,
      project_number TEXT,
      category_code TEXT,
      number_category_snapshot TEXT,
      full_year INTEGER,
      customer_id TEXT,
      entity_id TEXT,
      decision_owner_userid TEXT,
      maintenance_owner_userid TEXT,
      status TEXT,
      revision INTEGER NOT NULL DEFAULT 0,
      next_followup_at TEXT,
      source_channel TEXT,
      created_at TEXT,
      updated_at TEXT
    );
    -- 商机协作人：同一人同角色唯一
    CREATE TABLE IF NOT EXISTS opportunity_members (
      id TEXT PRIMARY KEY,
      opportunity_id TEXT,
      userid TEXT,
      role TEXT,
      created_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_opp_member_unique ON opportunity_members(opportunity_id, userid, role);
    CREATE INDEX IF NOT EXISTS idx_opp_member_opp ON opportunity_members(opportunity_id);
    -- 人员自动分配规则（草稿/版本化，管理端维护）
    CREATE TABLE IF NOT EXISTS assignment_rules (
      id TEXT PRIMARY KEY,
      version INTEGER,
      priority INTEGER,
      enabled INTEGER,
      category_code TEXT,
      region TEXT,
      industry TEXT,
      decision_owner_userid TEXT,
      candidate_userids TEXT,
      role_slots TEXT,
      effective_at TEXT,
      maintainer_userid TEXT,
      created_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_assign_rule_enabled ON assignment_rules(enabled, priority);
    -- 项目成员：每岗位唯一主负责人（active=1 部分唯一索引）
    CREATE TABLE IF NOT EXISTS project_members (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      userid TEXT,
      role TEXT,
      active INTEGER DEFAULT 1,
      revision INTEGER NOT NULL DEFAULT 0,
      created_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_project_member_active ON project_members(project_id, role) WHERE active = 1;
    CREATE INDEX IF NOT EXISTS idx_project_member_project ON project_members(project_id);

    -- ============================================================
    -- 合同实施门禁（任务书 §6/§7）：项目执行态
    --   project_execution 是「实施阶段已启动/暂停」的本地权威记录。
    --   implementation_status: NOT_STARTED | READY | RUNNING | SUSPENDED | DONE
    --   start_action_id 为启动幂等键（同一 requestId 只启动一次）；
    --   revision 为实施计划版本（对外暴露 revision+1），primary_contract_id 记录主合同。
    -- ============================================================
    CREATE TABLE IF NOT EXISTS project_execution (
      project_id TEXT PRIMARY KEY,
      implementation_status TEXT NOT NULL DEFAULT 'NOT_STARTED',
      primary_contract_id TEXT,
      revision INTEGER NOT NULL DEFAULT 0,
      start_action_id TEXT,
      started_by TEXT,
      started_at TEXT,
      updated_at TEXT
    );
    CREATE TABLE IF NOT EXISTS implementation_events (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      action TEXT NOT NULL,           -- start | suspend | resume
      actor TEXT,
      reason TEXT,
      detail TEXT,
      at TEXT NOT NULL
    );

    -- ============================================================
    -- 阶段责任与交接机制（任务书 §2/§5/§8；参考 Zoho Blueprint 模式）
    --   stage_assignments：每对象主流程「当前阶段主办」有效期记账。
    --     约束：每 (object_type, object_id) 主流程最多一条 ACTIVE 责任记录；
    --           COMMITTING 交接期间不得出现两个 ACTIVE（服务层提交前断言 + 本处
    --           部分唯一索引兜底：仅对 status='ACTIVE' 记录唯一）。
    --     历史关闭记录（ENDED）不覆盖删除。
    --   stage_handoffs：交接单（状态机 + 版本/哈希 + 截止 + 接收/批准记录）。
    -- ============================================================
    CREATE TABLE IF NOT EXISTS stage_assignments (
      id TEXT PRIMARY KEY,
      object_type TEXT NOT NULL,                  -- opportunity | project
      object_id TEXT NOT NULL,
      internal_stage TEXT,                        -- 内部阶段（保留 REVIEW/REVISION 等本地权威阶段）
      stage_visit_id TEXT,                        -- 阶段到访轮次：回退重进生成新 visit
      owner_userid TEXT,                          -- 当前阶段主办
      status TEXT NOT NULL DEFAULT 'ACTIVE',      -- ACTIVE | ENDED
      effective_from TEXT,
      effective_to TEXT,
      rule_version INTEGER,
      revision INTEGER NOT NULL DEFAULT 0,
      handoff_id TEXT,                            -- 来源交接单 id（种子记录为空）
      created_at TEXT NOT NULL
    );
    -- 每对象主流程最多一条 ACTIVE（部分唯一索引：仅 ACTIVE 参与唯一）
    CREATE UNIQUE INDEX IF NOT EXISTS idx_stage_assign_active
      ON stage_assignments(object_type, object_id) WHERE status = 'ACTIVE';
    CREATE INDEX IF NOT EXISTS idx_stage_assign_obj
      ON stage_assignments(object_type, object_id, status);

    CREATE TABLE IF NOT EXISTS stage_handoffs (
      id TEXT PRIMARY KEY,
      object_type TEXT NOT NULL,
      object_id TEXT NOT NULL,
      from_stage TEXT,
      to_stage TEXT NOT NULL,
      from_userid TEXT,
      to_userid TEXT,
      source_revision INTEGER,                    -- 对象 revision 快照（创建时）
      assignment_revision INTEGER,                -- 发起时当前 ACTIVE 责任 revision
      draft_id TEXT,
      rule_version INTEGER,
      payload_hash TEXT,                          -- 交接包 hash（防旧卡接收）
      status TEXT NOT NULL DEFAULT 'DRAFT',
        -- DRAFT | PENDING_APPROVAL | PENDING_ACCEPT | COMMITTING | ACTIVE
        -- | REJECTED | CANCELLED | EXPIRED | NEEDS_RECONCILIATION
      due_at TEXT,
      accepted_by TEXT,
      accepted_at TEXT,
      decision_by TEXT,
      decision_at TEXT,
      commit_action_id TEXT,                      -- 提交动作幂等键（查原结果/恢复）
      rejection_reason TEXT,
      payload TEXT,                               -- 交接包 JSON（结果/材料/下一步/任务/风险）
      checklist TEXT,                             -- 缺项清单 JSON
      exception TEXT,                             -- 业务事实例外标记 JSON（如 SIGNED）
      request_id TEXT,                            -- 创建幂等键
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_handoff_obj ON stage_handoffs(object_type, object_id, status);
    CREATE INDEX IF NOT EXISTS idx_handoff_to ON stage_handoffs(to_userid, status);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_handoff_request
      ON stage_handoffs(request_id) WHERE request_id IS NOT NULL;

    -- ============================================================
    -- 文件导入暂存（C16）：把 Excel 导入待确认数据从内存 Map 迁到持久层。
    --   按 userid+chatid+message 绑定，重启不丢；同用户不同会话互不覆盖（靠 chatid/message 区分）。
    --   status: pending 待确认 | confirmed 已导入 | cancelled 已取消 | expired 已过期。
    --   expires_at 为 ISO 时间（TTL 仍生效：takeImport 检查未过期且 status=pending）。
    -- ============================================================
    CREATE TABLE IF NOT EXISTS file_imports (
      id TEXT PRIMARY KEY,
      userid TEXT NOT NULL,
      chatid TEXT,
      message_id TEXT,
      filename TEXT,
      kind TEXT NOT NULL,                 -- project | opportunity
      good_json TEXT,                     -- JSON 数组：可导入的有效行
      bad_json TEXT,                      -- JSON 数组：错误行（lineNo+reason+data）
      duplicate_json TEXT,                -- JSON 数组：重复行（当前分类体系无重复概念时为空数组）
      status TEXT NOT NULL DEFAULT 'pending', -- pending | confirmed | cancelled | expired
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_file_import_owner
      ON file_imports(userid, chatid, status);
    CREATE INDEX IF NOT EXISTS idx_file_import_msg
      ON file_imports(message_id);

    -- ============================================================
    -- 文件产物（artifact）：错误清单 CSV / 导出 Excel/PDF 等实体文件落 data/artifacts/，
    --   本表只存元数据与存储路径（与对象 owner 绑定，供下载/打开入口）。
    -- ============================================================
    CREATE TABLE IF NOT EXISTS artifacts (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,                 -- import_error_csv | export_excel | export_pdf | ...
      filename TEXT,
      mime TEXT,
      size INTEGER,
      storage_path TEXT,
      owner_userid TEXT,
      object_type TEXT,
      object_id TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_artifact_owner ON artifacts(owner_userid, kind);
    CREATE INDEX IF NOT EXISTS idx_artifact_object ON artifacts(object_type, object_id);

    -- ============================================================
    -- 文件投递记录（C17）：一次 artifact 原生发送（企微 uploadMedia → replyMedia /
    --   sendMediaMessage）的落库记录。artifact 与投递解耦：一个 artifact 可多次投递（重试/重发）
    --   复用同一实体文件，不重复生成；状态如实反映 SDK 调用结果，失败不伪装成功。
    --   status: QUEUED 待发 | SENDING 发送中 | SENT 已发送 | FAILED 失败 | UNKNOWN 结果未知（超时/网络）
    --   transport_request_id：媒体 media_id（上传成功后回填，供排查/重发复用）
    -- ============================================================
    CREATE TABLE IF NOT EXISTS deliveries (
      id TEXT PRIMARY KEY,
      artifact_id TEXT NOT NULL,
      chatid TEXT,
      media_id TEXT,
      status TEXT NOT NULL DEFAULT 'QUEUED',
      transport_request_id TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at TEXT NOT NULL,
      sent_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_delivery_artifact ON deliveries(artifact_id, created_at);

    -- ============================================================
    -- 持久动作记录（card_actions，§六.3/§六.7 按钮执行收尾）
    --   卡片按钮只引用随机 opaque token；token → 本表记录（真实业务引用 + 所有权 + 版本 + 过期 + 处理结果）。
    --   幂等以本表 status 为权威，跨重启/多实例安全（不再依赖进程内 Map）。
    --   status: PENDING 待处理 | RUNNING 办理中(已领取) | HANDLED 已处理 | EXPIRED 已过期 | FAILED 执行失败
    --   F09 原子领取：lease_owner/lease_until 用于跨进程 CAS 领取（lease 过期可恢复重领）；
    --   business_key 供业务侧幂等去重（如 resend/import 的业务单号）。
    -- ============================================================
    CREATE TABLE IF NOT EXISTS card_actions (
      token TEXT PRIMARY KEY,
      action TEXT NOT NULL,
      object_type TEXT,
      object_id TEXT,
      draft_id TEXT,
      expected_revision INTEGER,
      request_id TEXT,
      owner_userid TEXT,
      chatid TEXT,
      status TEXT NOT NULL DEFAULT 'PENDING', -- PENDING | RUNNING | HANDLED | EXPIRED | FAILED
      result_json TEXT,
      handled_by TEXT,
      lease_owner TEXT,
      lease_until TEXT,
      business_key TEXT,
      expires_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_card_action_status ON card_actions(status);
    CREATE INDEX IF NOT EXISTS idx_card_action_object ON card_actions(object_type, object_id);

    -- ============================================================
    -- 项目看板（按项目清单 Excel 原表结构）
    --   project_board_projects：项目级字段（项目名/编号/联系人/位置/是否已出方案）
    --   project_board_items：一个项目下多条识别内容（识别类型/内容/数量）
    --   项目级字段在页面按合并单元格展示；所有登录用户可编辑，变更写审计表。
    -- ============================================================
    CREATE TABLE IF NOT EXISTS project_board_projects (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      project_number TEXT,
      name TEXT NOT NULL,
      contact TEXT,
      location TEXT,
      proposal_status TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      revision INTEGER NOT NULL DEFAULT 0,
      created_by TEXT,
      created_at TEXT NOT NULL,
      updated_by TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_pb_project_number
      ON project_board_projects(project_number)
      WHERE project_number IS NOT NULL AND project_number <> '';
    CREATE INDEX IF NOT EXISTS idx_pb_sort ON project_board_projects(sort_order, created_at);

    CREATE TABLE IF NOT EXISTS project_board_items (
      id TEXT PRIMARY KEY,
      board_project_id TEXT NOT NULL,
      recognition_type TEXT,
      recognition_content TEXT,
      quantity REAL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_pb_item_project
      ON project_board_items(board_project_id, sort_order, created_at);

    CREATE TABLE IF NOT EXISTS project_board_audit (
      id TEXT PRIMARY KEY,
      board_project_id TEXT,
      action TEXT NOT NULL,
      actor_userid TEXT,
      actor_name TEXT,
      before_json TEXT,
      after_json TEXT,
      at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_pb_audit_project
      ON project_board_audit(board_project_id, at);

    CREATE TABLE IF NOT EXISTS project_board_meta (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at TEXT NOT NULL
    );
  `);
  // 旧库补列迁移（CREATE TABLE IF NOT EXISTS 不会给已存在的表加新列，需幂等 ALTER）
  const ensureColumn = (table, col, ddl) => {
    try {
      const cols = db.prepare(`PRAGMA table_info(${table})`).all();
      if (!cols.some((c) => c.name === col)) {
        execWithBusyRetry(db, `ALTER TABLE ${table} ADD COLUMN ${ddl}`);
      }
    } catch { /* 表不存在或只读时忽略 */ }
  };
  ensureColumn('task_work', 'task_category', "task_category TEXT NOT NULL DEFAULT 'presales'");
  ensureColumn('mtg_action_items', 'task_category', "task_category TEXT NOT NULL DEFAULT 'presales'");
  ensureColumn('mtg_meetings', 'recorder_userid', "recorder_userid TEXT NOT NULL DEFAULT ''");
  ensureColumn('mtg_meetings', 'confirm_userids_json', "confirm_userids_json TEXT NOT NULL DEFAULT '[]'");
  // 阶段分工规则扩展列（任务书 §8：流程类型/源目标阶段/事件/岗位选择器/批准动作/清单/接收方式/期限/升级/例外）
  ensureColumn('assignment_rules', 'flow_type', 'flow_type TEXT');
  ensureColumn('assignment_rules', 'from_stage', 'from_stage TEXT');
  ensureColumn('assignment_rules', 'to_stage', 'to_stage TEXT');
  ensureColumn('assignment_rules', 'trigger_event', 'trigger_event TEXT');
  ensureColumn('assignment_rules', 'role_selector', 'role_selector TEXT');
  ensureColumn('assignment_rules', 'approver_action', 'approver_action TEXT');
  ensureColumn('assignment_rules', 'checklist', 'checklist TEXT');
  ensureColumn('assignment_rules', 'accept_mode', 'accept_mode TEXT');
  ensureColumn('assignment_rules', 'due_hours', 'due_hours INTEGER');
  ensureColumn('assignment_rules', 'escalate_to_userid', 'escalate_to_userid TEXT');
  ensureColumn('assignment_rules', 'exception_policy', 'exception_policy TEXT');
  // 无权限人员发起的创建申请：记录其选择的审核人，便于卡片与确认中心留痕。
  ensureColumn('change_drafts', 'approver_userid', 'approver_userid TEXT');
  ensureColumn('change_drafts', 'approver_name', 'approver_name TEXT');
  // F09：card_actions 原子领取扩展列（增量迁移，兼容旧表）
  ensureColumn('card_actions', 'lease_owner', 'lease_owner TEXT');
  ensureColumn('card_actions', 'lease_until', 'lease_until TEXT');
  ensureColumn('card_actions', 'business_key', 'business_key TEXT');
  // DSH 商机建档恢复：远端唯一键结果和本地后续步骤分别持久化。
  ensureColumn('business_numbers', 'remote_create_state', "remote_create_state TEXT NOT NULL DEFAULT 'PENDING'");
  ensureColumn('business_numbers', 'twenty_id', 'twenty_id TEXT');
  ensureColumn('business_numbers', 'profile_state', "profile_state TEXT NOT NULL DEFAULT 'PENDING'");
  ensureColumn('business_numbers', 'ext_state', "ext_state TEXT NOT NULL DEFAULT 'PENDING'");
  ensureColumn('business_numbers', 'members_state', "members_state TEXT NOT NULL DEFAULT 'PENDING'");
  ensureColumn('business_numbers', 'project_number', 'project_number TEXT');
  ensureColumn('opportunity_profiles', 'project_number', 'project_number TEXT');
  // 商机扩展字段（字段目录中 storageMapping.store='crm_opp_meta_ext' 的 19 个扩展字段）
  try {
    execWithBusyRetry(db, `CREATE TABLE IF NOT EXISTS crm_opp_meta_ext (
      opportunity_id TEXT NOT NULL,
      field TEXT NOT NULL,
      value TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (opportunity_id, field)
    );`);
  } catch { /* ignore */ }
  ensured = true;
  return db;
}

export function uid(prefix) {
  return `${prefix}-${Date.now()}-${Math.floor(Math.random() * 100000)}`;
}

/** 测试用：清空协作库表 */
export function __resetCollabForTest() {
  const db = ensureCollab();
  db.exec('DELETE FROM task_work; DELETE FROM task_history; DELETE FROM extensions; DELETE FROM actions; DELETE FROM outbox;');
  db.exec('DELETE FROM crm_stage_history; DELETE FROM crm_opp_meta;');
  try { db.exec('DELETE FROM crm_opp_meta_ext;'); } catch { /* ignore */ }
  db.exec('DELETE FROM sales_lost_events; DELETE FROM sales_revive_events;');
  db.exec('DELETE FROM mtg_action_items; DELETE FROM mtg_meetings;');
  db.exec('DELETE FROM cust_entity_projects;');
  db.exec('DELETE FROM change_draft_create_requests; DELETE FROM change_draft_items; DELETE FROM change_confirm_tasks; DELETE FROM change_drafts;');
  db.exec('DELETE FROM opportunity_projects;');
  db.exec('DELETE FROM number_sequences; DELETE FROM business_numbers;');
  db.exec('DELETE FROM opportunity_members; DELETE FROM opportunity_profiles;');
  db.exec('DELETE FROM assignment_rules; DELETE FROM project_members;');
  db.exec('DELETE FROM stage_assignments; DELETE FROM stage_handoffs;');
  db.exec('DELETE FROM project_execution; DELETE FROM implementation_events;');
  try {
    db.exec('DELETE FROM project_board_items; DELETE FROM project_board_projects; DELETE FROM project_board_audit; DELETE FROM project_board_meta;');
  } catch { /* ignore */ }
  // 文件导入暂存 + 产物元数据（C16）
  try { db.exec('DELETE FROM file_imports;'); } catch { /* ignore */ }
  try {
    // 清理 artifact 实体文件（可选：表元数据删除后，落盘文件一并清，避免测试残留）
    const rows = db.prepare('SELECT storage_path FROM artifacts').all();
    for (const r of rows) {
      if (!r?.storage_path) continue;
      try { rmSync(r.storage_path, { force: true }); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  try { db.exec('DELETE FROM artifacts;'); } catch { /* ignore */ }
  // 文件投递记录（C17）
  try { db.exec('DELETE FROM deliveries;'); } catch { /* ignore */ }
  // 持久动作记录（card_actions）
  try { db.exec('DELETE FROM card_actions;'); } catch { /* ignore */ }
  ensured = true;
  return db;
}

export { nowSql };
