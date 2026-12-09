/**
 * 一次性回填：为现有 Twenty 商机建立 crm_opp_meta（漏斗 snapshot 与金额统计用）
 * 用法：cd ~/xiaoxin && node scripts/backfill-opp-meta.mjs
 *
 * 诚实原则：
 * - amountFen 由 Twenty amountMicros/10000 得出（1元=1_000_000 micros=100分）。
 * - currency 取 amount.currencyCode，默认 CNY。
 * - created_business_date 无可靠来源（Twenty 无创建日期字段），**不伪造**，留空 →
 *   cohort 批次转化会如实显示"历史不足"，直到有新商机经 upsertOppMeta 写入创建日期。
 * - customer_id 本系统暂无与 Twenty company 的本地映射，留空；后续可认领补充。
 */
import { listOpportunitiesRaw } from '../src/core/repo.js';
import { upsertOppMeta } from '../src/core/collab/funnel.js';

const SYSTEM = { userid: 'system:backfill', name: '系统回填', roleCode: 'admin', level: 100 };

const opps = await listOpportunitiesRaw({ limit: 500 });
let n = 0, withAmount = 0, withCreated = 0;
for (const o of opps) {
  const micros = o.amount?.amountMicros ? Number(o.amount.amountMicros) : null;
  const amountFen = micros != null && micros > 0 ? Math.round(micros / 10000) : null;
  const currency = o.amount?.currencyCode || 'CNY';
  // 用 Twenty 真实 createdAt 作创建业务日期（YYYY-MM-DD），供漏斗 cohort 批次转化分母
  const createdBusinessDate = o.createdAt ? String(o.createdAt).slice(0, 10) : null;
  const r = upsertOppMeta(SYSTEM, { opportunityId: o.id, amountFen, currency, createdBusinessDate });
  if (r.ok) { n++; if (amountFen) withAmount++; if (createdBusinessDate) withCreated++; }
}
console.log(`回填完成：商机 ${opps.length}，成功 ${n}，其中有金额 ${withAmount}，有创建日期 ${withCreated}`);
console.log('创建日期取自 Twenty createdAt（真实），cohort 批次转化据其计算分母。');
