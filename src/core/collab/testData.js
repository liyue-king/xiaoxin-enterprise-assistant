const TEST_DATA_MARKER = /(?:^|[^A-Z0-9])(?:ZZ_?BOT_|ZZ_AUTO_|E2E_)/i;
const LEGACY_TEST_NAME = /^(?:幂等商机|测试商机|D7[-_ ]?测试商机)/i;

export function hasTestDataMarker(value) {
  return TEST_DATA_MARKER.test(String(value || ''));
}

export function isTestOpportunityRecord(opportunity) {
  if (!opportunity || typeof opportunity !== 'object') return false;
  const company = opportunity.company;
  const companyName = typeof company === 'string'
    ? company
    : company?.name;
  return hasTestDataMarker(opportunity.name)
    || hasTestDataMarker(companyName)
    || LEGACY_TEST_NAME.test(String(opportunity.name || '').trim());
}
