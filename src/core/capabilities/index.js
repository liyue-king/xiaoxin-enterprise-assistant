import { registerCapabilities, listCapabilities, getCapability, executeCapability } from './registry.js';
import { capabilities as customerCaps } from './customer.js';
import { capabilities as opportunityCaps } from './opportunity.js';
import { capabilities as projectTaskCaps } from './projectTask.js';
import { capabilities as handoffCaps } from './handoff.js';
import { capabilities as meetingCaps } from './meeting.js';
import { capabilities as meetingDecisionCaps } from './meetingDecision.js';
import { capabilities as financeCaps } from './financeContract.js';
import { capabilities as knowledgeCaps } from './knowledge.js';
import { capabilities as assetCaps } from './assets.js';
import { capabilities as rulesCaps } from './rulesNotify.js';
import { capabilities as identityCaps } from './identity.js';
import { capabilities as analyticsCaps } from './analytics.js';
import { capabilities as workbenchCaps } from './workbenchSolution.js';
import { capabilities as dispatchCaps } from './dispatch.js';
import { capabilities as projectNumberCaps } from './projectNumbers.js';

export const registeredCount = registerCapabilities([...customerCaps, ...opportunityCaps, ...projectTaskCaps, ...handoffCaps, ...meetingCaps, ...meetingDecisionCaps, ...financeCaps, ...knowledgeCaps, ...assetCaps, ...rulesCaps, ...identityCaps, ...analyticsCaps, ...workbenchCaps, ...dispatchCaps, ...projectNumberCaps]);
export { listCapabilities, getCapability, executeCapability };
