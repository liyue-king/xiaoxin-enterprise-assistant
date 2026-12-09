// 合同与财务能力模块（CAP-071~074、076~080）。
import * as FL from '../collab/financeLedger.js';
import * as PE from '../collab/projectExecution.js';
import { canDoAction } from '../authz.js';

function fail(code, message) { const e = new Error(message || code); e.code = code; return e; }
function unwrap(r, fallback) { if (r && typeof r === 'object' && r.ok === false) throw fail(r.code || fallback, r.message || r.code || fallback); return r; }
function need(p, k, code) { const v = p?.[k]; if (v === undefined || v === null || String(v).trim() === '') throw fail(code, '缺少参数：' + k); return v; }
function requestIdOf(p) {
  const value = String(p?.requestId || p?.operationKey || '').trim();
  if (!value) throw fail('REQUEST_ID_REQUIRED', '缺少稳定 requestId/operationKey');
  return value;
}
function checkedAttachment(user, p, context = {}) {
  const result = FL.authorizeContractAttachment(user, p?.attachmentFileId || p?.attachmentId, context);
  if (!result.ok) throw fail(result.code || 'ATTACHMENT_REQUIRED', result.message || '附件不可用');
  return result.asset;
}
function financeView(user) {
  if (!canDoAction(user, 'finance.view') && !canDoAction(user, 'finance.record')) {
    throw fail('FORBIDDEN', '当前岗位无权查看合同与财务明细');
  }
}

export const capabilities = [
  {
    id: 'CAP-071', name: 'contract.create', description: '登记财务合同草稿（项目/客户/合同号/金额）。', intentExamples: ['登记这个合同，附件在这里'], params: {
      projectId: { type: 'string', required: false, description: '项目ID' }, projectNumber: { type: 'string', required: false },
      customer: { type: 'string', required: false }, contractNo: { type: 'string', required: true },
      customerId: { type: 'string', required: false }, opportunityId: { type: 'string', required: false },
      entityId: { type: 'string', required: false }, attachmentFileId: { type: 'string', required: true },
      amountYuan: { type: 'number', required: true }, taxMode: { type: 'string', required: false }, terms: { type: 'string', required: false },
      requestId: { type: 'string', required: true },
    }, mode: 'WRITE', handler: async (user, p) => {
      const attachment = checkedAttachment(user, p, { projectId: p.projectId || null });
      return unwrap(FL.createContractDraft(user, {
        ...p,
        attachmentFileId: attachment.id,
        requestId: requestIdOf(p),
      }), 'CONTRACT_CREATE_FAILED');
    },
  },
  {
    id: 'CAP-072', name: 'contract.attach', description: '给项目补合同草稿（项目/公司/范围匹配）。', intentExamples: ['给这个项目补上合同'], params: {
      projectId: { type: 'string', required: true }, projectNumber: { type: 'string', required: false }, customer: { type: 'string', required: false },
      contractNo: { type: 'string', required: true }, attachmentFileId: { type: 'string', required: true },
      amountYuan: { type: 'number', required: true }, terms: { type: 'string', required: false },
      requestId: { type: 'string', required: true },
    }, mode: 'WRITE', handler: async (user, p) => {
      const attachment = checkedAttachment(user, p, { projectId: p.projectId });
      return unwrap(FL.createContractDraft(user, {
        ...p,
        attachmentFileId: attachment.id,
        requestId: requestIdOf(p),
      }), 'CONTRACT_ATTACH_FAILED');
    },
  },
  {
    id: 'CAP-073', name: 'contract.list', description: '查询项目合同及核验状态/汇总。', intentExamples: ['这个项目合同齐了吗', '这个合同还剩多少钱没收'], params: {
      projectId: { type: 'string', required: false }, contractId: { type: 'string', required: false },
    }, mode: 'READ', handler: async (user, p) => {
      financeView(user);
      if (p.contractId) {
        const detail = FL.getContractDetail(user, p.contractId);
        if (!detail.ok) throw fail(detail.code || 'NO_CONTRACT', detail.message || '合同不存在');
        return { contract: detail.contract, summary: detail.summary, attachments: detail.attachments };
      }
      return { contracts: FL.listContractsByProject(need(p, 'projectId', 'MISSING_PROJECT_ID')) };
    },
  },
  {
    id: 'CAP-074', name: 'contract.verify', description: '授权核验合同（需证据，正式更新状态）。', intentExamples: ['核验这份合同'], params: {
      contractId: { type: 'string', required: true }, evidence: { type: 'string', required: false }, attachmentId: { type: 'string', required: true },
      signedAt: { type: 'string', required: false }, effectiveFrom: { type: 'string', required: false }, effectiveTo: { type: 'string', required: false },
      expectedRevision: { type: 'number', required: true }, requestId: { type: 'string', required: true },
    }, mode: 'APPROVE', handler: async (user, p) => {
      const contractId = need(p, 'contractId', 'MISSING_CONTRACT_ID');
      const contract = FL.getContract(contractId);
      if (!contract) throw fail('NO_CONTRACT', '合同不存在');
      const attachment = checkedAttachment(user, p, { projectId: contract.project_id, contractId });
      let expectedRevision = Number(need(p, 'expectedRevision', 'REVISION_REQUIRED'));
      if (['DRAFT', 'REJECTED', 'LEGACY_UNVERIFIED'].includes(contract.verification_status)) {
        const submitted = unwrap(FL.submitForVerification(user, contractId, {
          expectedRevision,
          requestId: `${requestIdOf(p)}:submit`,
        }), 'CONTRACT_SUBMIT_FAILED');
        expectedRevision = submitted.revision;
      }
      return unwrap(FL.verifyContract(user, contractId, {
        ...p,
        attachmentId: attachment.id,
        expectedRevision,
        requestId: requestIdOf(p),
      }), 'CONTRACT_VERIFY_FAILED');
    },
  },
  {
    id: 'CAP-075', name: 'project.execution.read', description: '读取项目实施执行状态与合同门禁信息（缺口：无独立门禁解释服务）。', intentExamples: ['为什么这个项目还不能开工'], params: {
      projectId: { type: 'string', required: true },
    }, mode: 'READ', handler: async (user, p) => {
      const canFinance = canDoAction(user, 'finance.view') || canDoAction(user, 'finance.record');
      return {
        execution: PE.getExecution(need(p, 'projectId', 'MISSING_PROJECT_ID')),
        contracts: canFinance ? FL.listContractsByProject(p.projectId) : [],
        contractsHidden: !canFinance,
        gateExplanationAvailable: false,
      };
    },
  },
  {
    id: 'CAP-076', name: 'project.execution.start', description: '申请并启动项目实施（合同门禁/审批/版本检查）。', intentExamples: ['启动这个项目的实施'], params: {
      projectId: { type: 'string', required: true }, contractId: { type: 'string', required: true }, requestId: { type: 'string', required: false }, expectedRevision: { type: 'number', required: false },
    }, mode: 'APPROVE', handler: async (user, p) => unwrap(PE.claimStart(need(p, 'projectId', 'MISSING_PROJECT_ID'), { ...p, startedBy: user.userid }), 'PROJECT_START_FAILED'),
  },
  {
    id: 'CAP-077', name: 'finance.contract.summary', description: '合同应收/到账/核销明细与汇总。', intentExamples: ['这个合同还剩多少钱没收'], params: { contractId: { type: 'string', required: true } }, mode: 'READ',
    handler: async (user, p) => {
      const detail = FL.getContractDetail(user, need(p, 'contractId', 'MISSING_CONTRACT_ID'));
      if (!detail.ok) throw fail(detail.code || 'NO_CONTRACT', detail.message || '合同不存在');
      return detail.summary;
    },
  },
  {
    id: 'CAP-078', name: 'finance.receivable.add', description: '添加应收节点（期数/金额/日期）。', intentExamples: ['合同第二期十万，下月底应收'], params: {
      contractId: { type: 'string', required: true }, seq: { type: 'number', required: false }, condition: { type: 'string', required: false },
      amountYuan: { type: 'number', required: true }, dueDate: { type: 'string', required: true },
      requestId: { type: 'string', required: true },
    }, mode: 'WRITE', handler: async (user, p) => unwrap(FL.addReceivable(user, need(p, 'contractId', 'MISSING_CONTRACT_ID'), {
      ...p,
      requestId: requestIdOf(p),
    }), 'RECEIVABLE_ADD_FAILED'),
  },
  {
    id: 'CAP-079', name: 'finance.receipt.add', description: '确认到账及凭据（财务确认）。', intentExamples: ['收到五万，凭证是这份文件'], params: {
      contractId: { type: 'string', required: false }, amountYuan: { type: 'number', required: true }, receivedDate: { type: 'string', required: false },
      payer: { type: 'string', required: false }, evidence: { type: 'string', required: true },
      requestId: { type: 'string', required: true },
    }, mode: 'APPROVE', handler: async (user, p) => unwrap(FL.addReceipt(user, {
      ...p,
      requestId: requestIdOf(p),
    }), 'RECEIPT_ADD_FAILED'),
  },
  {
    id: 'CAP-080', name: 'finance.allocate', description: '到账核销分配（不得超额）。', intentExamples: ['把这笔五万核销到第二期'], params: {
      receiptId: { type: 'string', required: true }, receivableId: { type: 'string', required: true }, amountYuan: { type: 'number', required: true },
      requestId: { type: 'string', required: true },
    }, mode: 'APPROVE', handler: async (user, p) => unwrap(FL.allocate(user, {
      ...p,
      requestId: requestIdOf(p),
    }), 'ALLOCATE_FAILED'),
  },
  { id: 'CAP-110', name: 'project.execution.status', description: '读取项目实施执行状态。', intentExamples: ['这个项目是否已经开始实施'], params: { projectId: { type: 'string', required: true } }, mode: 'READ', handler: async (user, p) => ({ execution: PE.getExecution(need(p, 'projectId', 'MISSING_PROJECT_ID')) }) },
];
