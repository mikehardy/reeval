import { allPass, defineConfig } from 'reeval'
import { opencode } from 'reeval/agent'

// Real OpenCode only (O), with GOOGLE_GENERATIVE_AI_API_KEY: the agent searches the web with its
// websearch tool, which the adapter points at Exa's hosted MCP server, keyless.
export default defineConfig({
  gate: allPass(),
  agents: opencode({ model: process.env.REEVAL_REAL_MODEL ?? 'google/gemini-3.8-flash' }),
})
