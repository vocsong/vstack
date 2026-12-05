import { evaluateCompletion } from './guard.mjs';

function extractText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(part => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function extractLastAssistantMessage(event) {
  if (typeof event === 'string') return event;
  if (!event || typeof event !== 'object') return '';
  if (typeof event.lastAssistantMessage === 'string') return event.lastAssistantMessage;
  if (typeof event.text === 'string') return event.text;
  if (event.message?.role === 'assistant') return extractText(event.message.content);
  if (Array.isArray(event.messages)) {
    for (let i = event.messages.length - 1; i >= 0; i--) {
      const m = event.messages[i];
      if (m?.role === 'assistant') return extractText(m.content);
    }
  }
  return '';
}

/**
 * Create a project-scoped Pi extension guard for `agent_end`.
 * Note: Pi `agent_end` runs after assistant output is finalized; it enforces completion
 * by queuing a bounded follow-up turn before `agent_settled` and recording explicit
 * incomplete/blocked guard status on exhaustion or controller error, rather than
 * retracting already-streamed transcript text.
 */
export function createPiGuard({ configPath, readStatus, budgetStore, maxCorrections = 1 } = {}) {
  let lastDecision = null;
  function activate(pi) {
    pi.on('agent_end', async (event, ctx) => {
      const sessionId = ctx?.sessionId ?? event?.sessionId ?? 'pi-session';
      const cancelled = event?.aborted === true || event?.cancelled === true || event?.stopReason === 'aborted' || event?.stopReason === 'error';
      if (cancelled) {
        lastDecision = {
          action: 'escalate',
          outcome: 'blocked',
          verified: false,
          reason: 'INCONCLUSIVE: turn ended due to cancellation or error; completion is not verified.',
          missingChecks: [],
          reasons: ['TURN_INTERRUPTED'],
          status: null,
        };
        ctx?.ui?.setStatus?.('vstack-guard', 'INCONCLUSIVE: turn interrupted (unverified)');
        return lastDecision;
      }
      const message = extractLastAssistantMessage(event);
      const decision = await evaluateCompletion({
        configPath,
        readStatus,
        budgetStore,
        sessionId,
        message,
        maxCorrections,
      });
      lastDecision = decision;
      if (decision.action === 'block') {
        ctx?.ui?.setStatus?.('vstack-guard', `Verification required: ${decision.missingChecks.join(', ') || 'missing proof'}`);
        pi.sendMessage(
          { customType: 'vstack-guard', content: decision.reason, display: true },
          { deliverAs: 'followUp', triggerTurn: true },
        );
      } else if (decision.action === 'escalate') {
        ctx?.ui?.setStatus?.('vstack-guard', `BLOCKED: ${decision.missingChecks.join(', ') || 'unverified'}`);
      } else if (decision.outcome === 'verified') {
        ctx?.ui?.setStatus?.('vstack-guard', undefined);
      } else {
        ctx?.ui?.setStatus?.('vstack-guard', `${decision.reportKind ?? 'INCONCLUSIVE'}: incomplete handoff`);
      }
      return decision;
    });
  }
  activate.lastDecision = () => lastDecision;
  return activate;
}

/** Default project extension entry: fails closed unless VSTACK_CONTROLLER_CONFIG is supplied by the host. */
export default function vstackPiExtension(pi) {
  const configPath = process.env.VSTACK_CONTROLLER_CONFIG;
  const maxCorrections = /^\d+$/.test(process.env.VSTACK_HOOK_MAX_CORRECTIONS ?? '')
    ? Number(process.env.VSTACK_HOOK_MAX_CORRECTIONS)
    : 1;
  return createPiGuard({ configPath, maxCorrections })(pi);
}
