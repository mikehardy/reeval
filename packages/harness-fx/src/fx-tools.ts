import { commonTool, type HarnessV1BuiltinTool } from '@ai-sdk/harness'
import { tool } from '@ai-sdk/provider-utils'
import { z } from 'zod'

// biome-ignore lint/suspicious/noExplicitAny: as in the AI SDK's own adapter catalogs
type BuiltinTool = HarnessV1BuiltinTool<any, any>

/*
 * fx's own tools, by the `name` its ACP `tool_call` updates carry, which `@ai-sdk/harness-acp`
 * matches before the title. Each is keyed by the name reeval's trajectory reads (`bash`, `write`,
 * `edit`, `webFetch`, `webSearch`); fx's file tools take `path`, not the common `file_path`, so
 * only `bash`, `glob`, `grep` and `webSearch` are common tools. The rest keep fx's names
 * (`toolbox` opens skills, MCP servers and deferred tools; skill-opening `toolbox` calls are
 * rewritten to `skill` in {@link FxStreamTranslator}; `read_tool_result` reads spilled tool
 * output; `subagent` delegates a task; `ask_user_question` prompts the user).
 */
export const FX_BUILTIN_TOOLS = {
  bash: commonTool('bash', {
    nativeName: 'shell',
    toolUseKind: 'bash',
    inputSchema: z.looseObject({ command: z.string() }),
  }),
  write: {
    ...tool({ inputSchema: z.looseObject({ path: z.string(), content: z.string() }) }),
    nativeName: 'write_file',
    toolUseKind: 'edit',
  },
  edit: {
    ...tool({
      inputSchema: z.looseObject({
        path: z.string(),
        old_string: z.string(),
        new_string: z.string(),
      }),
    }),
    nativeName: 'edit_file',
    toolUseKind: 'edit',
  },
  delete_file: {
    ...tool({ inputSchema: z.looseObject({ path: z.string() }) }),
    toolUseKind: 'edit',
  },
  read: {
    ...tool({ inputSchema: z.looseObject({ path: z.string() }) }),
    nativeName: 'read_file',
    toolUseKind: 'readonly',
  },
  glob: commonTool('glob', {
    nativeName: 'glob_files',
    toolUseKind: 'readonly',
    inputSchema: z.looseObject({ pattern: z.string() }),
  }),
  grep: commonTool('grep', {
    nativeName: 'grep_files',
    toolUseKind: 'readonly',
    inputSchema: z.looseObject({ pattern: z.string() }),
  }),
  webSearch: commonTool('webSearch', {
    nativeName: 'web_search',
    toolUseKind: 'readonly',
    inputSchema: z.looseObject({ query: z.string() }),
  }),
  webFetch: {
    ...tool({ inputSchema: z.looseObject({ url: z.string() }) }),
    nativeName: 'web_fetch',
    toolUseKind: 'readonly',
  },
  skill: {
    ...tool({ inputSchema: z.looseObject({}) }),
    toolUseKind: 'readonly',
  },
  toolbox: {
    ...tool({ inputSchema: z.looseObject({}) }),
    toolUseKind: 'readonly',
  },
  read_tool_result: {
    ...tool({ inputSchema: z.looseObject({}) }),
    toolUseKind: 'readonly',
  },
  ask_user_question: {
    ...tool({ inputSchema: z.looseObject({}) }),
  },
  // Runs a task in a subagent; the subagent's own tool calls aren't in fx's ACP stream.
  subagent: {
    ...tool({ inputSchema: z.looseObject({}) }),
  },
} as const satisfies Record<string, BuiltinTool>

export type FxBuiltinTools = typeof FX_BUILTIN_TOOLS
