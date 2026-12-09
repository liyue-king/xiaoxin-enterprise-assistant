/**
 * Xiaoxin · 多步骤执行与部分成功恢复（V3.1 §9.4 / E07 / E08 / T13）
 *
 * 一批确认可含：建项目、绑负责人、建任务、通知。跨系统不假装是一个可整体回滚的事务。
 * 每步持久保存 step_id 与可恢复状态：pending | running | done | failed | unknown。
 * 只恢复未成功步骤；已成功步骤保留，不重复创建。
 *
 * 存储：SQLite（conv.db）batches / batch_steps。
 */
import { getDb, nowSql } from './db.js';

function ensure() {
  const db = getDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS batches (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'running', -- running | partial | done | failed | unknown
      payload TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS batch_steps (
      batch_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      result TEXT,
      detail TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (batch_id, step_id)
    );
  `);
  return db;
}

export function createBatch(id, kind, payload, steps) {
  const db = ensure();
  const ts = nowSql();
  db.prepare(`INSERT OR REPLACE INTO batches (id,kind,status,payload,created_at,updated_at) VALUES (?,?, 'running', ?, ?, ?)`).run(
    id,
    kind,
    payload ? JSON.stringify(payload) : null,
    ts,
    ts,
  );
  for (const s of steps) {
    db.prepare(`INSERT OR REPLACE INTO batch_steps (batch_id,step_id,name,status,updated_at) VALUES (?,?,?, 'pending', ?)`).run(
      id,
      s.stepId,
      s.name || s.stepId,
      ts,
    );
  }
  return getBatch(id);
}

function setStep(batchId, stepId, status, result, detail) {
  const db = ensure();
  db.prepare(`UPDATE batch_steps SET status=?, result=?, detail=?, updated_at=? WHERE batch_id=? AND step_id=?`).run(
    status,
    result ? JSON.stringify(result) : null,
    detail ? String(detail).slice(0, 300) : null,
    nowSql(),
    batchId,
    stepId,
  );
}

function computeStatus(batchId) {
  const db = ensure();
  const rows = db.prepare(`SELECT status FROM batch_steps WHERE batch_id=?`).all(batchId);
  const any = (s) => rows.some((r) => r.status === s);
  let status = 'done';
  if (any('unknown')) status = 'unknown';
  else if (any('failed')) status = any('done') ? 'partial' : 'failed';
  else if (any('pending') || any('running')) status = 'running';
  db.prepare(`UPDATE batches SET status=?, updated_at=? WHERE id=?`).run(status, nowSql(), batchId);
  return status;
}

export function getBatch(id) {
  const db = ensure();
  const b = db.prepare(`SELECT * FROM batches WHERE id=?`).get(id);
  if (!b) return null;
  const steps = db.prepare(`SELECT * FROM batch_steps WHERE batch_id=? ORDER BY rowid`).all(id);
  return { ...b, steps };
}

/**
 * 执行批次。steps: [{ stepId, name, deps?:[stepId], run: async()=>result, reconcile?: async()=>result|null, producesKey?: boolean }]
 * 已 done 的步骤跳过（幂等/恢复）。返回 { status, steps, results }。
 */
export async function runBatch(batchId, steps) {
  ensure();
  const existing = getBatch(batchId);
  const state = new Map((existing?.steps || []).map((s) => [s.step_id, s.status]));
  const results = new Map();
  // 恢复已有 done 结果
  for (const s of existing?.steps || []) {
    if (s.status === 'done' && s.result) results.set(s.step_id, JSON.parse(s.result));
  }

  for (const step of steps) {
    const prev = state.get(step.stepId);
    if (prev === 'done') {
      continue; // 已成功，跳过（不重复执行）
    }
    // 依赖未成功则暂停
    const depOk = (step.deps || []).every((d) => results.has(d) || state.get(d) === 'done');
    if (!depOk) {
      setStep(batchId, step.stepId, 'pending', null, '前置步骤未完成，暂停');
      continue;
    }
    setStep(batchId, step.stepId, 'running');
    try {
      const out = await step.run(results);
      results.set(step.stepId, out);
      setStep(batchId, step.stepId, 'done', out);
    } catch (err) {
      // 结果未知：先回查，命中视为成功
      let found = null;
      try {
        found = step.reconcile ? await step.reconcile(results) : null;
      } catch {
        /* ignore */
      }
      if (found) {
        results.set(step.stepId, found);
        setStep(batchId, step.stepId, 'done', found, '通过外部回查恢复');
      } else {
        const unknown = /timeout|ETIMEDOUT|EAI_AGAIN|socket|network/i.test(err.message) || step.unknownOnError;
        setStep(batchId, step.stepId, unknown ? 'unknown' : 'failed', null, err.message);
      }
    }
  }

  const status = computeStatus(batchId);
  const b = getBatch(batchId);
  return { status, steps: b.steps, results: Object.fromEntries(results), batch: b };
}

/** 渲染批次回执（分步真实结果，不虚报） */
export function renderBatchReceipt(batch) {
  const nameMap = { create_project: '建项目', bind_owners: '绑定四负责人', create_task: '建技术任务', notify: '发送通知' };
  const statusCn = { done: '成功', running: '进行中', partial: '部分成功', failed: '失败', unknown: '结果待核对', pending: '未执行' };
  const lines = [`🧾 立项执行结果（${statusCn[batch.status] || batch.status}）`];
  for (const s of batch.steps) {
    const nm = nameMap[s.name] || s.name || s.step_id;
    lines.push(`· ${nm}：${statusCn[s.status] || s.status}${s.detail ? '（' + s.detail + '）' : ''}`);
  }
  if (batch.status === 'partial' || batch.status === 'unknown') {
    lines.push('_仅恢复未成功步骤，已成功部分不回滚、不重复创建。_');
  }
  return lines.join('\n');
}
