// Real-agent presets driven by REEVAL_AGENT=<name>: `REEVAL_AGENT=claude-code pnpm eval`.
// Each runs in Docker (`REEVAL_AGENT=<name> pnpm reeval image build` once), judges on a model
// of its own provider where there is one, and needs the keys in its comment in .env.local.
import type { ReevalConfig } from 'reeval'
import type { Agent } from 'reeval/agent'
import {
  antigravity,
  claudeCode,
  codex,
  cursor,
  fx,
  goose,
  grokBuild,
  opencode,
  pi,
} from 'reeval/agent'
import { vercel } from 'reeval/gateway'
import { docker } from 'reeval/sandbox'

const inDocker = (agent: Agent, judge: string): Partial<ReevalConfig> => ({
  agents: agent,
  sandbox: docker(),
  judge: { model: judge },
})

export const AGENTS: Record<string, Partial<ReevalConfig>> = {
  // ANTHROPIC_API_KEY, for the agent and the judge
  'claude-code': inDocker(claudeCode({ model: 'claude-sonnet-5' }), 'anthropic/claude-sonnet-5'),
  // CURSOR_API_KEY, and GOOGLE_GENERATIVE_AI_API_KEY for the judge
  cursor: inDocker(cursor({ model: 'composer-2.5' }), 'google/gemini-3.8-flash'),
  // OPENAI_API_KEY, for the agent and the judge: OpenAI judges with gpt-6-luna, its decision model
  codex: inDocker(codex({ model: 'gpt-5.6-luna' }), 'openai/gpt-6-luna'),
  // GOOGLE_GENERATIVE_AI_API_KEY, for the agent (its model's provider picks the key) and the judge
  opencode: inDocker(opencode({ model: 'google/gemini-3.8-flash' }), 'google/gemini-3.8-flash'),
  // GOOGLE_GENERATIVE_AI_API_KEY, for the agent and the judge
  goose: inDocker(goose({ model: 'google/gemini-3.8-flash' }), 'google/gemini-3.8-flash'),
  // GOOGLE_GENERATIVE_AI_API_KEY, for the agent and the judge
  pi: inDocker(pi({ model: 'google/gemini-3.8-flash' }), 'google/gemini-3.8-flash'),
  // GEMINI_API_KEY, and GOOGLE_GENERATIVE_AI_API_KEY for the judge (the same key works for both)
  antigravity: inDocker(
    antigravity({ model: 'gemini-3.8-flash-medium' }),
    'google/gemini-3.8-flash',
  ),
  // AI_GATEWAY_API_KEY, for the agent and the judge: fx runs a gateway id like this one only
  // through Vercel AI Gateway or OpenRouter; Vercel serves Jev as a judge but no language model
  fx: {
    ...inDocker(fx({ model: 'anthropic/claude-sonnet-5' }), 'typesafe-ai/jev-1.14.0'),
    gateway: [vercel()],
  },
  // XAI_API_KEY, and GOOGLE_GENERATIVE_AI_API_KEY for the judge
  'grok-build': inDocker(grokBuild({ model: 'grok-4.6' }), 'google/gemini-3.8-flash'),
}

/** Real-agent config override when `REEVAL_AGENT` is set; empty object otherwise. */
export function realAgent(name = process.env.REEVAL_AGENT): Partial<ReevalConfig> {
  if (!name) return {}
  const preset = AGENTS[name]
  if (!preset) {
    throw new Error(
      `Unknown REEVAL_AGENT "${name}". Choose one of: ${Object.keys(AGENTS).join(', ')}`,
    )
  }
  return preset
}
