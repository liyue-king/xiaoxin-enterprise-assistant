import { canReadField } from './authz.js';

export function proposalForUser(user, proposal) {
  if (!proposal) return null;
  const canReadTechnical = canReadField(user, 'project.tech_solution');
  const canReadEstimate = canReadField(user, 'project.estimate');
  return {
    version: proposal.version,
    ...(canReadTechnical ? { technical: proposal.technicalSummary } : {}),
    ...(canReadEstimate ? { estimate: proposal.estimateSummary } : {}),
    submitter: proposal.submitter,
    technicalHidden: !canReadTechnical,
    estimateHidden: !canReadEstimate,
  };
}
