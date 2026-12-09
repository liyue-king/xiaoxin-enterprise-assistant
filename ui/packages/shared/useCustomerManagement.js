import { reactive, ref } from 'vue';
import { apiPost, requestId } from './api.js';

function localDateTimeValue(date = new Date()) {
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

function toIso(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function normalizeCompanyIds(value) {
  const source = Array.isArray(value) ? value : [];
  return [...new Set(source.map((item) => String(item || '').trim()).filter(Boolean))];
}

function stableIds(...values) {
  return [...new Set(values
    .flatMap((value) => (Array.isArray(value) ? value : [value]))
    .map((value) => String(value || '').trim())
    .filter(Boolean))];
}

function profileStableIds(profile) {
  const bindings = Array.isArray(profile?.bindings) ? profile.bindings : [];
  const accountId = String(
    profile?.accountId
    || bindings.find((item) => item?.objectType === 'account')?.objectId
    || '',
  ).trim();
  return {
    accountId: accountId || null,
    companyIds: stableIds(
      profile?.companyIds,
      profile?.memberCompanyIds,
      bindings
        .filter((item) => item?.objectType === 'company')
        .map((item) => item?.objectId),
    ),
  };
}

function sourceMemberCompanies(source) {
  const explicit = Array.isArray(source?.memberCompanies)
    ? source.memberCompanies
    : [];
  const ids = stableIds(
    source?.memberCompanyIds,
    explicit.map((item) => item?.id),
    source?.kind === 'company' ? source?.id : [],
  );
  const names = new Map(
    explicit
      .filter((item) => item?.id)
      .map((item) => [String(item.id), String(item.name || item.id)]),
  );
  return ids.map((id) => ({ id, name: names.get(id) || id }));
}

/**
 * Merge the CRM account projection into the local write-capable customer
 * workspace. Formal relationships are resolved by accountId/companyId only.
 * Names are used solely to produce a clearly marked read-only fallback when no
 * stable identifier is available.
 */
export function mergeCustomerAccountProjection({
  accounts = [],
  companies = [],
  customerProfiles = [],
  opportunities = [],
  interactions = [],
  people = [],
} = {}) {
  const profilesByAccount = new Map();
  const profilesByCompany = new Map();
  const profilesToAppend = [];
  for (const profile of customerProfiles) {
    const ids = profileStableIds(profile);
    if (ids.accountId && !profilesByAccount.has(ids.accountId)) {
      profilesByAccount.set(ids.accountId, profile);
    }
    for (const companyId of ids.companyIds) {
      if (!profilesByCompany.has(companyId)) {
        profilesByCompany.set(companyId, profile);
      }
    }
    profilesToAppend.push(profile);
  }

  let sources = accounts.length
    ? accounts
    : companies.length
      ? companies.map((company) => ({
        id: company.id,
        name: company.name,
        kind: 'company',
        memberCompanyIds: [company.id],
        memberCompanies: [{ id: company.id, name: company.name }],
        memberNames: [company.name],
        contactCount: people.filter((person) => person.companyId === company.id).length,
        opportunityCount: opportunities.filter((item) => item.companyId === company.id).length,
      }))
      : [...new Set(opportunities.map((item) => item.company).filter(Boolean))]
        .map((name) => ({
          id: `opportunity-company:${name}`,
          name,
          kind: 'derived',
          memberNames: [name],
          contactCount: 0,
          opportunityCount: opportunities.filter((item) => item.company === name).length,
        }));
  sources = Array.isArray(sources) ? sources : [];
  const usedProfiles = new Set();

  const rows = sources.map((source) => {
    const members = sourceMemberCompanies(source);
    let profile = source.kind === 'account'
      ? profilesByAccount.get(String(source.id))
      : profilesByCompany.get(String(source.id));
    if (!profile) {
      profile = members
        .map((member) => profilesByCompany.get(member.id))
        .find(Boolean) || null;
    }
    if (profile) usedProfiles.add(profile);
    const stableProfileIds = profileStableIds(profile);
    let memberCompanyIds = stableIds(
      members.map((member) => member.id),
      stableProfileIds.companyIds,
    );
    let nameFallback = false;
    if (source.kind === 'derived') {
      if (!memberCompanyIds.length) {
        memberCompanyIds = stableIds(
          companies
            .filter((company) => String(company.name || '') === String(source.name || ''))
            .map((company) => company.id),
        );
      }
      nameFallback = true;
    }
    const stableLookup = new Set(memberCompanyIds);
    const relatedInteractions = interactions
      .filter((item) => stableLookup.has(String(item.companyId || '')))
      .slice()
      .sort((left, right) => (
        Date.parse(right.occurredAt || '') - Date.parse(left.occurredAt || '')
      ));
    const relatedOpportunities = opportunities.filter((item) => (
      item.companyId
        ? stableLookup.has(String(item.companyId))
        : nameFallback && String(item.company || '') === String(source.name || '')
    ));
    const relatedContacts = people.filter((person) => (
      stableLookup.has(String(person.companyId || ''))
    ));
    const memberNames = [...new Set([
      ...(source.memberNames || []),
      ...members.map((member) => member.name),
      ...(Array.isArray(profile?.memberCompanies)
        ? profile.memberCompanies.map((member) => member?.name)
        : []),
    ].map((name) => String(name || '').trim()).filter(Boolean))];
    return {
      ...source,
      id: profile?.id || source.id,
      customerWorkspaceId: profile?.id || null,
      crmObjectType: ['account', 'company'].includes(source.kind) ? source.kind : null,
      crmObjectId: ['account', 'company'].includes(source.kind) ? String(source.id) : null,
      accountId: stableProfileIds.accountId
        || (source.kind === 'account' ? String(source.id) : null),
      companyIds: memberCompanyIds,
      memberCompanyIds,
      memberCompanies: members,
      memberNames,
      associationEvidence: profile
        ? source.kind === 'account' ? 'accountId' : 'companyId'
        : nameFallback
          ? 'name-fallback'
          : memberCompanyIds.length
            ? 'companyId'
            : 'unbound',
      associationReadOnly: !profile || nameFallback,
      ownerUserid: profile?.ownerUserid || source.ownerUserid
        || source.maintenanceOwnerUserid || '',
      ownerName: profile?.ownerName || source.ownerName || null,
      industry: profile?.industry ?? source.industry ?? null,
      region: profile?.region ?? source.region ?? null,
      contactCount: Math.max(
        Number(source.contactCount || 0),
        relatedContacts.length,
        Number(profile?.contactCount || 0),
      ),
      opportunityCount: Math.max(
        Number(source.opportunityCount || 0),
        relatedOpportunities.length,
        Number(profile?.opportunityCount || 0),
      ),
      amountFen: relatedOpportunities.reduce(
        (sum, item) => sum + Number(item.amountFen || 0),
        0,
      ),
      latestFollowupAt: relatedInteractions[0]?.occurredAt
        || profile?.latestFollowupAt
        || source.latestFollowupAt
        || source.latestInteractionAt
        || null,
      nextFollowupAt: profile?.nextFollowupAt
        || source.nextFollowupAt
        || relatedInteractions.find((item) => item.nextContactAt)?.nextContactAt
        || null,
      nextStep: source.nextStep
        || relatedInteractions.find((item) => item.nextAction)?.nextAction
        || null,
      collaboratorUserids: profile?.collaboratorUserids || [],
    };
  });

  for (const profile of profilesToAppend) {
    if (usedProfiles.has(profile)) continue;
    const ids = profileStableIds(profile);
    const memberCompanyIds = stableIds(ids.companyIds);
    const memberLookup = new Set(memberCompanyIds);
    const relatedOpportunities = opportunities.filter(
      (item) => item.companyId && memberLookup.has(String(item.companyId)),
    );
    rows.push({
      ...profile,
      id: profile.id,
      customerWorkspaceId: profile.id,
      crmObjectType: ids.accountId
        ? 'account'
        : memberCompanyIds.length
          ? 'company'
          : null,
      crmObjectId: ids.accountId || memberCompanyIds[0] || null,
      accountId: ids.accountId,
      companyIds: memberCompanyIds,
      memberCompanyIds,
      memberNames: stableIds([
        profile.name,
        ...(profile.memberCompanies || []).map((member) => member.name),
      ]),
      kind: 'local',
      associationEvidence: ids.accountId
        ? 'accountId'
        : memberCompanyIds.length
          ? 'companyId'
          : 'local',
      associationReadOnly: false,
      opportunityCount: Math.max(
        Number(profile.opportunityCount || 0),
        relatedOpportunities.length,
      ),
      amountFen: relatedOpportunities.reduce(
        (sum, item) => sum + Number(item.amountFen || 0),
        0,
      ),
    });
  }
  return rows;
}

function retainRequestKey(error) {
  const status = Number(error?.status || 0);
  return status === 0 || status === 202 || status === 409 || status >= 500;
}

export function useCustomerManagement() {
  const contactOpen = ref(false);
  const contactBusy = ref(false);
  const contactError = ref('');
  const contactNotice = ref('');
  const contactForm = reactive({
    companyId: '',
    name: '',
    jobTitle: '',
    phone: '',
    email: '',
  });

  const followupOpen = ref(false);
  const followupBusy = ref(false);
  const followupError = ref('');
  const followupNotice = ref('');
  const followupForm = reactive({
    companyId: '',
    interactionType: '拜访',
    occurredAt: localDateTimeValue(),
    summary: '',
    needStatus: '暂无具体需求',
    nextAction: '',
    nextContactAt: '',
  });

  const operationKeys = new Map();

  function keyFor(scope) {
    if (!operationKeys.has(scope)) {
      operationKeys.set(scope, requestId(`customer-${scope}`));
    }
    return operationKeys.get(scope);
  }

  function clearKey(scope) {
    operationKeys.delete(scope);
  }

  function resetContact() {
    Object.assign(contactForm, {
      companyId: '',
      name: '',
      jobTitle: '',
      phone: '',
      email: '',
    });
    contactError.value = '';
    contactNotice.value = '';
    clearKey('contact');
  }

  function openContact({ companyIds = [], name = '', jobTitle = '' } = {}) {
    resetContact();
    contactForm.companyId = normalizeCompanyIds(companyIds)[0] || '';
    contactForm.name = String(name || '');
    contactForm.jobTitle = String(jobTitle || '');
    contactOpen.value = true;
  }

  function closeContact() {
    contactOpen.value = false;
  }

  async function submitContact() {
    contactError.value = '';
    contactNotice.value = '';
    const companyId = String(contactForm.companyId || '').trim();
    const name = String(contactForm.name || '').trim();
    const jobTitle = String(contactForm.jobTitle || '').trim();
    const phone = String(contactForm.phone || '').trim();
    const email = String(contactForm.email || '').trim();
    if (!companyId) {
      contactError.value = '请选择联系人所属客户单位';
      return null;
    }
    if (!name) {
      contactError.value = '请填写联系人姓名';
      return null;
    }

    contactBusy.value = true;
    const operationKey = keyFor('contact');
    try {
      const result = await apiPost('/api/crm/people', {
        companyId,
        name,
        jobTitle,
        phone: phone || undefined,
        email: email || undefined,
        operationKey,
      });
      clearKey('contact');
      contactNotice.value = result?.requiresApproval
        ? '联系人已提交审核，审核通过后才会创建'
        : (result?.replayed
          ? '同一请求已恢复原联系人，未重复创建'
          : '联系人已创建并关联到客户单位');
      contactOpen.value = false;
      return result;
    } catch (error) {
      if (!retainRequestKey(error)) clearKey('contact');
      contactError.value = error?.message || '联系人创建失败';
      throw error;
    } finally {
      contactBusy.value = false;
    }
  }

  function resetFollowup() {
    Object.assign(followupForm, {
      companyId: '',
      interactionType: '拜访',
      occurredAt: localDateTimeValue(),
      summary: '',
      needStatus: '暂无具体需求',
      nextAction: '',
      nextContactAt: '',
    });
    followupError.value = '';
    followupNotice.value = '';
    clearKey('followup');
  }

  function openFollowup({ companyIds = [], customerName = '' } = {}) {
    resetFollowup();
    followupForm.companyId = normalizeCompanyIds(companyIds)[0] || '';
    if (customerName) {
      followupForm.nextAction = `继续跟进${customerName}`;
    }
    followupOpen.value = true;
  }

  function closeFollowup() {
    followupOpen.value = false;
  }

  async function submitFollowup() {
    followupError.value = '';
    followupNotice.value = '';
    const companyId = String(followupForm.companyId || '').trim();
    const summary = String(followupForm.summary || '').trim();
    const occurredAt = toIso(followupForm.occurredAt);
    const nextContactAt = followupForm.nextContactAt
      ? toIso(followupForm.nextContactAt)
      : null;
    if (!companyId) {
      followupError.value = '请选择本次跟进对应的客户单位';
      return null;
    }
    if (!summary) {
      followupError.value = '请填写沟通结果';
      return null;
    }
    if (!occurredAt) {
      followupError.value = '请选择有效的跟进时间';
      return null;
    }
    if (followupForm.nextContactAt && !nextContactAt) {
      followupError.value = '下次联系时间格式无效';
      return null;
    }

    followupBusy.value = true;
    const operationKey = keyFor('followup');
    try {
      const result = await apiPost('/api/crm/interactions', {
        companyId,
        interactionType: String(followupForm.interactionType || '拜访').trim(),
        occurredAt,
        summary,
        needStatus: String(followupForm.needStatus || '').trim() || null,
        nextAction: String(followupForm.nextAction || '').trim() || null,
        nextContactAt,
        externalKey: operationKey,
        requestId: operationKey,
      });
      clearKey('followup');
      followupNotice.value = result?.replayed
        ? '同一请求已恢复原跟进记录，未重复登记'
        : '客户跟进已登记并刷新客户时间线';
      followupOpen.value = false;
      return result;
    } catch (error) {
      if (!retainRequestKey(error)) clearKey('followup');
      followupError.value = error?.message || '客户跟进登记失败';
      throw error;
    } finally {
      followupBusy.value = false;
    }
  }

  return {
    contactOpen,
    contactBusy,
    contactError,
    contactNotice,
    contactForm,
    openContact,
    closeContact,
    submitContact,
    followupOpen,
    followupBusy,
    followupError,
    followupNotice,
    followupForm,
    openFollowup,
    closeFollowup,
    submitFollowup,
  };
}

export const CUSTOMER_MANAGEMENT_LIMITS = Object.freeze({
  supportedContactFields: ['companyId', 'name', 'jobTitle'],
  unsupportedContactActions: ['edit', 'delete', 'link-existing'],
  unsupportedCustomerActions: ['owner-transfer', 'collaborator-management'],
});
