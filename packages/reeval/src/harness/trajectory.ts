import { normalizeStream as normalize } from '@reeval/agents'
import { SANDBOX_ROOT, WORKSPACE_DIR } from '@reeval/sandbox-docker'

/** The workspace's root, slot 0's (`/reeval/workspace/`) or a shared machine's slot's (`/reeval-s2/…`). */
export const WORKSPACE_PATH = new RegExp(`^${SANDBOX_ROOT}(?:-s\\d+)?/${WORKSPACE_DIR}/`)

/**
 * Matches the sandbox's workspace prefix (including bare `workdir`, macOS `/private/` aliases, and
 * `/reeval(-sN)?/workspace/`) so recorded file paths normalize to workspace-relative paths on both
 * container and host sandboxes.
 */
export function workspacePrefix(workdir: string, aliases: readonly string[] = []): RegExp {
  const candidates = new Set<string>()
  const add = (dir: string) => {
    const normalized = dir.replaceAll('\\', '/').replace(/\/+$/, '')
    if (!normalized || WORKSPACE_PATH.test(`${normalized}/`)) return
    candidates.add(normalized)
    if (normalized.startsWith('/private/')) candidates.add(normalized.slice('/private'.length))
  }
  add(workdir)
  for (const alias of aliases) add(alias)
  if (candidates.size === 0) return WORKSPACE_PATH
  const escaped = [...candidates].map((d) => `${d.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:/|$)`)
  return new RegExp(`^(?:${WORKSPACE_PATH.source.slice(1)}|${escaped.join('|')})`)
}

/** `normalizeStream` with edit paths relative to reeval's workspace, as the driver runs it. */
export const normalizeStream = (...[parts, startedAt, options]: Parameters<typeof normalize>) =>
  normalize(parts, startedAt, { workspace: WORKSPACE_PATH, ...options })
