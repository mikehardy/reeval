// Unit and CLI integration tests for `reeval sessions` (Claude Code & Cursor MVP).
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'node:test'
import { getSession, listSessionEvents, openSessionsDb } from '../src/sessions/db.ts'
import { ingestHookPayload } from '../src/sessions/hook.ts'
import {
  buildHookCommand,
  CLAUDE_CODE_EVENTS,
  CURSOR_EVENTS,
  initSessionHooks,
} from '../src/sessions/init.ts'
import { sessionsDbPath, sessionsSpoolDir } from '../src/sessions/paths.ts'
import { buildSessionsReport, formatSessionsReport } from '../src/sessions/report.ts'
import { snapshotContext } from '../src/sessions/snapshot.ts'
import { classifySessionSlice, evaluateSpec } from '../src/sessions/spec.ts'
import { generateSessionEval } from '../src/sessions/to-eval.ts'
import { parseTranscriptJsonl } from '../src/sessions/transcript.ts'
import type { SessionSpec } from '../src/sessions/types.ts'
import { runCli } from './helpers.ts'

const dirs: string[] = []

function makeTempRepo(files: Record<string, string> = {}, initGit = true): string {
  const dir = mkdtempSync(join(tmpdir(), 'reeval-sessions-test-'))
  dirs.push(dir)
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, content, 'utf8')
  }
  if (initGit) {
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' })
    execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' })
    if (Object.keys(files).length > 0) {
      execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' })
    }
  }
  return dir
}

function runHookCli(cwd: string, harness: string, event: string | undefined, stdin: string) {
  const cli = join(import.meta.dirname, '..', 'dist', 'cli.js')
  const args = [cli, 'sessions', '_hook', harness, ...(event ? [event] : [])]
  return spawnSync(process.execPath, args, {
    cwd,
    input: stdin,
    encoding: 'utf8',
  })
}

afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop() as string
    rmSync(d, { recursive: true, force: true })
  }
})

describe('reeval sessions init', () => {
  test('installs idempotent fail-open hooks for Claude Code and Cursor while preserving user entries', () => {
    const repo = makeTempRepo({
      'package.json': '{"name":"demo"}\n',
      '.claude/settings.local.json': JSON.stringify(
        {
          permissions: { allow: ['Bash(pnpm test)'] },
          hooks: {
            SessionStart: [{ hooks: [{ type: 'command', command: 'echo user-hook' }] }],
          },
        },
        null,
        2,
      ),
      '.cursor/hooks.json': JSON.stringify(
        {
          version: 1,
          hooks: {
            stop: [{ command: 'echo cursor-user-hook' }],
          },
        },
        null,
        2,
      ),
    })

    const first = initSessionHooks({ cwd: repo })
    assert.equal(first.files.length, 2)
    assert.equal(first.files[0]?.status, 'updated')
    assert.equal(first.files[0]?.eventsAdded, CLAUDE_CODE_EVENTS.length)
    assert.equal(first.files[1]?.status, 'updated')
    assert.equal(first.files[1]?.eventsAdded, CURSOR_EVENTS.length)

    const claude = JSON.parse(readFileSync(join(repo, '.claude/settings.local.json'), 'utf8'))
    assert.deepEqual(claude.permissions, { allow: ['Bash(pnpm test)'] })
    assert.equal(claude.hooks.SessionStart.length, 2)
    assert.equal(claude.hooks.SessionStart[0].hooks[0].command, 'echo user-hook')
    assert.match(
      claude.hooks.SessionStart[1].hooks[0].command,
      /sessions _hook claude-code SessionStart/,
    )

    const cursor = JSON.parse(readFileSync(join(repo, '.cursor/hooks.json'), 'utf8'))
    assert.equal(cursor.version, 1)
    assert.equal(cursor.hooks.stop.length, 2)
    assert.equal(cursor.hooks.stop[0].command, 'echo cursor-user-hook')
    assert.match(cursor.hooks.stop[1].command, /sessions _hook cursor stop/)

    // Second run is strictly idempotent.
    const second = initSessionHooks({ cwd: repo })
    assert.equal(second.files[0]?.status, 'unchanged')
    assert.equal(second.files[0]?.eventsAdded, 0)
    assert.equal(second.files[0]?.eventsUnchanged, CLAUDE_CODE_EVENTS.length)
    assert.equal(second.files[1]?.status, 'unchanged')
    assert.equal(second.files[1]?.eventsAdded, 0)
    assert.equal(second.files[1]?.eventsUnchanged, CURSOR_EVENTS.length)
  })

  test('supports --claude-code, --cursor, --dry-run, and --json via CLI', async () => {
    const repo = makeTempRepo({ 'package.json': '{}\n' })

    const dry = await runCli(repo, ['sessions', 'init', '--claude-code', '--dry-run', '--json'])
    assert.equal(dry.code, 0, dry.stderr)
    const dryJson = JSON.parse(dry.stdout)
    assert.equal(dryJson.dryRun, true)
    assert.equal(dryJson.files.length, 1)
    assert.equal(dryJson.files[0].harness, 'claude-code')
    assert.equal(existsSync(join(repo, '.claude/settings.local.json')), false)

    const onlyCursor = await runCli(repo, ['sessions', 'init', '--cursor'])
    assert.equal(onlyCursor.code, 0, onlyCursor.stderr)
    assert.equal(existsSync(join(repo, '.cursor/hooks.json')), true)
    assert.equal(existsSync(join(repo, '.claude/settings.local.json')), false)
  })

  test('fail-open hook command resolves ./node_modules/.bin/reeval, falls back to PATH, and exits 0 silently when missing or failing', () => {
    const repo = makeTempRepo({ 'package.json': '{}\n' })
    const cmd = buildHookCommand('claude-code', 'SessionStart')

    // 1. Neither ./node_modules/.bin/reeval nor reeval on PATH -> silent exit 0.
    const missing = spawnSync('sh', ['-c', cmd], {
      cwd: repo,
      env: { PATH: '/usr/bin:/bin' },
      input: '{"session_id":"s1"}',
      encoding: 'utf8',
    })
    assert.equal(missing.status, 0)
    assert.equal(missing.stdout, '')
    assert.equal(missing.stderr, '')

    // 2. Local ./node_modules/.bin/reeval receives stdin and overrides PATH.
    const markerFile = join(repo, 'hook-called.txt')
    const localBin = join(repo, 'node_modules', '.bin', 'reeval')
    mkdirSync(join(localBin, '..'), { recursive: true })
    writeFileSync(
      localBin,
      `#!/bin/sh\nprintf '%s|' "$*" > "${markerFile}"\ncat >> "${markerFile}"\nexit 1\n`,
      'utf8',
    )
    chmodSync(localBin, 0o755)

    // Even when the local binary exits 1, the hook wrapper still exits 0 silently.
    const withLocal = spawnSync('sh', ['-c', cmd], {
      cwd: repo,
      env: { PATH: '/usr/bin:/bin' },
      input: '{"session_id":"s-local"}',
      encoding: 'utf8',
    })
    assert.equal(withLocal.status, 0)
    assert.equal(withLocal.stdout, '')
    assert.equal(withLocal.stderr, '')
    assert.equal(
      readFileSync(markerFile, 'utf8'),
      'sessions _hook claude-code SessionStart|{"session_id":"s-local"}',
    )
  })
})

describe('context snapshotter', () => {
  test('scans AGENTS.md, CLAUDE.md, .cursor/rules, .agents/skills, .mcp.json, and spec lazy doc bundles without storing content', () => {
    const repo = makeTempRepo({
      'AGENTS.md': '# Repo instructions\nFollow standard style.\n',
      'CLAUDE.md': '# Claude rules\nUse pnpm.\n',
      '.cursor/rules/always.mdc': '---\nalwaysApply: true\n---\nAlways apply this rule.\n',
      '.cursor/rules/ts-only.mdc':
        '---\nalwaysApply: false\nglobs: ["src/**/*.ts"]\n---\nTypeScript rule.\n',
      '.agents/skills/validation/SKILL.md':
        '---\nname: validation\ndescription: Run repo validation.\n---\n# Body\nDetailed validation steps.\n',
      '.mcp.json': '{"mcpServers":{"docs":{"command":"npx","args":["docs-mcp"]}}}\n',
      'okf-bundle/testing/guide.md': '# Testing guide\n'.repeat(200),
    })

    const spec: SessionSpec = {
      name: 'okf-bundle',
      bundleGlobs: ['okf-bundle/**/*.md'],
    }
    const snap = snapshotContext(repo, [spec])

    assert.equal(snap.fileCount, 7)
    assert.ok(snap.hash.length === 64)
    assert.ok(snap.gitSha && snap.gitSha.length >= 7)
    assert.equal(snap.gitBranch, 'main')
    assert.ok(snap.eagerTokensClaude > 0)
    assert.ok(snap.eagerTokensCursor > 0)
    assert.ok(snap.lazyTokens > 500)

    const skill = snap.files.find((f) => f.path === '.agents/skills/validation/SKILL.md')
    assert.ok(skill)
    assert.equal(skill.kind, 'skill')
    assert.equal(skill.skillName, 'validation')
    assert.ok(skill.eagerTokensClaude > 0, 'skill frontmatter is eager')
    assert.ok(skill.lazyTokens > 0, 'skill body is lazy')

    const alwaysRule = snap.files.find((f) => f.path === '.cursor/rules/always.mdc')
    assert.equal(alwaysRule?.alwaysApply, true)
    assert.ok((alwaysRule?.eagerTokensCursor ?? 0) > 0)
    assert.equal(alwaysRule?.eagerTokensClaude, 0)

    const globRule = snap.files.find((f) => f.path === '.cursor/rules/ts-only.mdc')
    assert.equal(globRule?.alwaysApply, false)
    assert.deepEqual(globRule?.globs, ['src/**/*.ts'])
    assert.equal(globRule?.eagerTokensCursor, 0)
    assert.ok((globRule?.lazyTokens ?? 0) > 0)

    const agentsMd = snap.files.find((f) => f.path === 'AGENTS.md')
    assert.equal(agentsMd?.eagerTokensClaude, 0, 'bare AGENTS.md is not auto-loaded by Claude Code')
    assert.ok((agentsMd?.eagerTokensCursor ?? 0) > 0)

    // Editing a spec doc changes the deterministic snapshot hash.
    writeFileSync(join(repo, 'okf-bundle/testing/guide.md'), '# Updated guide\n', 'utf8')
    const snap2 = snapshotContext(repo, [spec])
    assert.notEqual(snap2.hash, snap.hash)
  })
})

describe('Claude Code and Cursor hook ingestion & privacy invariant', () => {
  test('ingests Claude Code lifecycle + JSONL transcript (dedup requestId, ignore drift rows, scale bounded reads, detect bundle edit, zero leaks)', () => {
    const PROMPT_SENTINEL = 'TOP_SECRET_USER_PROMPT_SENTINEL_9911'
    const ASSISTANT_SENTINEL = 'ASSISTANT_PRIVATE_RESPONSE_SENTINEL_8822'
    const FILE_CONTENT_SENTINEL = 'SOURCE_FILE_BODY_SENTINEL_7733'
    const STDOUT_SENTINEL = 'TOOL_STDOUT_SECRET_SENTINEL_6644'
    const SECRET_KEY = 'sk-ant-api03-1234567890abcdef1234567890abcdef1234567890abcdef'

    const bigDocLines = Array.from(
      { length: 1000 },
      (_, i) => `Line ${i + 1}: documentation content.`,
    ).join('\n')
    const repo = makeTempRepo({
      'CLAUDE.md': '# Claude instructions\nAlways run pnpm lint.\n',
      '.agents/skills/check-skill/SKILL.md': '---\nname: check-skill\n---\nSkill body text.\n',
      'docs-bundle/huge.md': bigDocLines,
      'src/app.ts': `export const x = '${FILE_CONTENT_SENTINEL}'\n`,
      '.reeval/specs.json': JSON.stringify({
        name: 'docs-bundle',
        bundleGlobs: ['docs-bundle/**/*.md'],
      }),
    })

    const transcriptPath = join(repo, '.reeval', 'claude-transcript.jsonl')
    mkdirSync(join(transcriptPath, '..'), { recursive: true })
    const rows = [
      // Malformed / drift rows that must be ignored cleanly.
      'not valid json {',
      JSON.stringify({ type: 'api-request-blob', body: PROMPT_SENTINEL }),
      JSON.stringify({ type: 'file-history-snapshot', files: [] }),
      // User prompt (must NEVER be stored).
      JSON.stringify({
        type: 'user',
        timestamp: '2026-12-03T10:00:01.000Z',
        message: { role: 'user', content: PROMPT_SENTINEL },
      }),
      // Streamed assistant chunk 1 for req_1 (partial output).
      JSON.stringify({
        type: 'assistant',
        requestId: 'req_1',
        timestamp: '2026-12-03T10:00:05.000Z',
        message: {
          id: 'msg_1',
          role: 'assistant',
          model: 'claude-sonnet-5',
          usage: {
            input_tokens: 500,
            output_tokens: 40,
            cache_read_input_tokens: 12000,
            cache_creation_input_tokens: 3000,
          },
          content: [
            { type: 'text', text: ASSISTANT_SENTINEL },
            {
              type: 'tool_use',
              id: 'tu_read_1',
              name: 'Read',
              input: { file_path: join(repo, 'docs-bundle/huge.md'), offset: 1, limit: 100 },
            },
            {
              type: 'tool_use',
              id: 'tu_skill_1',
              name: 'Skill',
              input: { skill: 'check-skill' },
            },
          ],
        },
      }),
      // Duplicate chunk for req_1 with final output tokens (must dedup, NOT double-count).
      JSON.stringify({
        type: 'assistant',
        requestId: 'req_1',
        timestamp: '2026-12-03T10:00:06.000Z',
        costUSD: 0.042,
        message: {
          id: 'msg_1',
          role: 'assistant',
          model: 'claude-sonnet-5',
          usage: {
            input_tokens: 500,
            output_tokens: 120,
            cache_read_input_tokens: 12000,
            cache_creation_input_tokens: 3000,
          },
          content: [],
        },
      }),
      // Tool results (not counted as a new user turn; stdout must NOT be stored).
      JSON.stringify({
        type: 'user',
        timestamp: '2026-12-03T10:00:07.000Z',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tu_read_1', content: STDOUT_SENTINEL },
            { type: 'tool_result', tool_use_id: 'tu_skill_1', content: 'loaded' },
          ],
        },
      }),
      // Second API call with Edit and Bash (with secret in command that must be redacted).
      JSON.stringify({
        type: 'assistant',
        requestId: 'req_2',
        timestamp: '2026-12-03T10:00:12.000Z',
        costUSD: 0.018,
        message: {
          id: 'msg_2',
          role: 'assistant',
          model: 'claude-sonnet-5',
          usage: {
            input_tokens: 200,
            output_tokens: 80,
            cache_read_input_tokens: 15000,
            cache_creation_input_tokens: 0,
          },
          content: [
            {
              type: 'tool_use',
              id: 'tu_edit_1',
              name: 'Edit',
              input: {
                file_path: join(repo, 'src/app.ts'),
                old_string: FILE_CONTENT_SENTINEL,
                new_string: 'export const x = 2',
              },
            },
            {
              type: 'tool_use',
              id: 'tu_bash_1',
              name: 'Bash',
              input: { command: `API_KEY=${SECRET_KEY} pnpm test` },
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        timestamp: '2026-12-03T10:00:15.000Z',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tu_edit_1', content: 'ok' },
            {
              type: 'tool_result',
              tool_use_id: 'tu_bash_1',
              is_error: true,
              content: 'exit code 1',
            },
          ],
        },
      }),
    ]
    writeFileSync(transcriptPath, `${rows.join('\n')}\n`, 'utf8')

    // 1. SessionStart via real CLI fast-path
    const r1 = runHookCli(
      repo,
      'claude-code',
      'SessionStart',
      JSON.stringify({
        session_id: 'cc-sess-001',
        cwd: repo,
        timestamp: '2026-12-03T10:00:00.000Z',
      }),
    )
    assert.equal(r1.status, 0)
    assert.equal(r1.stdout, '')
    assert.equal(r1.stderr, '')

    // 2. InstructionsLoaded
    const r2 = runHookCli(
      repo,
      'claude-code',
      'InstructionsLoaded',
      JSON.stringify({
        session_id: 'cc-sess-001',
        cwd: repo,
        file_path: join(repo, 'CLAUDE.md'),
        load_reason: 'session_start',
        timestamp: '2026-12-03T10:00:00.500Z',
      }),
    )
    assert.equal(r2.status, 0)

    // 3. Stop
    const r3 = runHookCli(
      repo,
      'claude-code',
      'Stop',
      JSON.stringify({
        session_id: 'cc-sess-001',
        cwd: repo,
        transcript_path: transcriptPath,
        timestamp: '2026-12-03T10:00:20.000Z',
      }),
    )
    assert.equal(r3.status, 0)

    // Mutate bundle mid-session before SessionEnd.
    writeFileSync(join(repo, 'docs-bundle/huge.md'), `${bigDocLines}\nAppended line.\n`, 'utf8')

    // 4. SessionEnd (must stay idempotent with Stop — no doubled tokens or events!)
    const r4 = runHookCli(
      repo,
      'claude-code',
      'SessionEnd',
      JSON.stringify({
        session_id: 'cc-sess-001',
        cwd: repo,
        transcript_path: transcriptPath,
        timestamp: '2026-12-03T10:00:30.000Z',
      }),
    )
    assert.equal(r4.status, 0)

    // Spool file cleaned up on SessionEnd.
    assert.equal(existsSync(join(sessionsSpoolDir(repo), 'claude-code_cc-sess-001.jsonl')), false)

    const dbPath = sessionsDbPath(repo)
    const db = openSessionsDb(repo, dbPath)
    try {
      const sess = getSession(db, 'cc-sess-001')
      assert.ok(sess)
      assert.equal(sess.harness, 'claude-code')
      assert.equal(sess.model, 'claude-sonnet-5')
      assert.equal(sess.turns, 1)
      assert.equal(sess.inputTokens, 700) // 500 + 200 (req_1 deduped!)
      assert.equal(sess.outputTokens, 200) // 120 + 80
      assert.equal(sess.cacheReadTokens, 27000)
      assert.equal(sess.cacheWriteTokens, 3000)
      assert.equal(sess.turn1InputTokens, 15500)
      assert.equal(sess.costUsd, 0.06)
      assert.equal(sess.durationMs, 30_000)
      assert.equal(sess.toolCalls, 4)
      assert.equal(sess.toolErrors, 1)
      assert.equal(sess.bundleModified, true)
      assert.notEqual(sess.bundleHashStart, sess.bundleHashEnd)
      // Bounded Read (100 / 1000 lines) scaled to ~10% of the huge doc's lazy tokens!
      assert.ok(sess.lazyTokensRead > 0 && sess.lazyTokensRead < sess.lazyTokensAvailable * 0.25)

      const events = listSessionEvents(db, 'cc-sess-001')
      assert.ok(events.some((e) => e.type === 'session_start'))
      assert.ok(
        events.some(
          (e) =>
            e.type === 'file_read' && e.path === 'CLAUDE.md' && e.loadReason === 'session_start',
        ),
      )
      assert.ok(
        events.some(
          (e) => e.type === 'file_read' && e.path === 'docs-bundle/huge.md' && e.lineLimit === 100,
        ),
      )
      assert.ok(events.some((e) => e.type === 'skill_load' && e.skillName === 'check-skill'))
      assert.ok(events.some((e) => e.type === 'file_edit' && e.path === 'src/app.ts'))
      const shell = events.find((e) => e.type === 'shell_exec')
      assert.ok(shell)
      assert.equal(shell.program, 'pnpm test')
      assert.equal(shell.ok, false)
      assert.equal(shell.exitCode, 1)
      assert.ok(shell.command && !shell.command.includes(SECRET_KEY))
      assert.ok(events.some((e) => e.type === 'session_end'))

      // Checkpoint WAL so raw file bytes contain everything persisted in SQLite.
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);')
    } finally {
      db.close()
    }

    // Strict metadata-only privacy invariant: zero prompt/prose/code/stdout/secret bytes in DB.
    const rawDb = readFileSync(dbPath).toString('latin1')
    for (const forbidden of [
      PROMPT_SENTINEL,
      ASSISTANT_SENTINEL,
      FILE_CONTENT_SENTINEL,
      STDOUT_SENTINEL,
      SECRET_KEY,
    ]) {
      assert.equal(rawDb.includes(forbidden), false, `SQLite DB leaked ${forbidden}`)
    }
  })

  test('ingests Cursor hooks lifecycle, simulates .mdc rules, deduplicates afterFileEdit, and fails open on bad input', () => {
    const repo = makeTempRepo({
      'AGENTS.md': '# Agents\nUse strict mode.\n',
      '.cursor/rules/core.mdc': '---\nalwaysApply: true\n---\nCore rule.\n',
      '.cursor/rules/react.mdc':
        '---\nalwaysApply: false\nglobs: ["src/**/*.tsx"]\n---\nReact rule.\n',
      '.cursor/rules/unused.mdc':
        '---\nalwaysApply: false\nglobs: ["native/**"]\n---\nUnused rule.\n',
      'src/Button.tsx': 'export const Button = () => null\n',
    })

    // Malformed stdin and unknown harness must fail open with exit 0 and empty output.
    const badJson = runHookCli(repo, 'cursor', 'stop', '{broken json')
    assert.equal(badJson.status, 0)
    assert.equal(badJson.stdout, '')
    assert.equal(badJson.stderr, '')
    const badHarness = runHookCli(repo, 'unknown-harness', 'stop', '{}')
    assert.equal(badHarness.status, 0)

    const send = (event: string, payload: Record<string, unknown>) => {
      const r = runHookCli(
        repo,
        'cursor',
        event,
        JSON.stringify({ session_id: 'cur-sess-001', cwd: repo, ...payload }),
      )
      assert.equal(r.status, 0)
    }

    send('sessionStart', { model: 'composer-2.5', timestamp: '2026-12-03T11:00:00.000Z' })
    send('beforeSubmitPrompt', {
      prompt: 'PROMPT_MUST_NOT_BE_STORED_CURSOR',
      attachments: [{ filePath: join(repo, 'AGENTS.md') }],
      timestamp: '2026-12-03T11:00:01.000Z',
    })
    send('postToolUse', {
      tool_name: 'edit_file',
      tool_input: { file_path: join(repo, 'src/Button.tsx'), new_string: 'SECRET_CODE_BODY' },
      timestamp: '2026-12-03T11:00:05.000Z',
    })
    // Immediate afterFileEdit for the same file is deduplicated against postToolUse edit_file.
    send('afterFileEdit', {
      file_path: join(repo, 'src/Button.tsx'),
      timestamp: '2026-12-03T11:00:05.100Z',
    })
    send('postToolUseFailure', {
      tool_name: 'run_terminal_cmd',
      tool_input: { command: 'pnpm typecheck' },
      exit_code: 2,
      timestamp: '2026-12-03T11:00:10.000Z',
    })
    send('preCompact', { timestamp: '2026-12-03T11:00:12.000Z' })
    send('stop', {
      model: 'composer-2.5',
      usage: { input_tokens: 4000, output_tokens: 500, cache_read_tokens: 2000, cost_usd: 0.05 },
      timestamp: '2026-12-03T11:00:20.000Z',
    })
    send('sessionEnd', { timestamp: '2026-12-03T11:00:25.000Z' })

    // Spool cleaned up.
    assert.equal(existsSync(join(sessionsSpoolDir(repo), 'cursor_cur-sess-001.jsonl')), false)

    const db = openSessionsDb(repo)
    try {
      const sess = getSession(db, 'cur-sess-001')
      assert.ok(sess)
      assert.equal(sess.harness, 'cursor')
      assert.equal(sess.model, 'composer-2.5')
      assert.equal(sess.turns, 1)
      assert.equal(sess.preCompacts, 1)
      assert.equal(sess.toolCalls, 2)
      assert.equal(sess.toolErrors, 1)
      assert.equal(sess.inputTokens, 4000)
      assert.equal(sess.costUsd, 0.05)

      const events = listSessionEvents(db, 'cur-sess-001')
      const edits = events.filter((e) => e.type === 'file_edit' && e.path === 'src/Button.tsx')
      assert.equal(edits.length, 1, 'afterFileEdit deduplicated against postToolUse edit_file')
      assert.ok(
        events.some(
          (e) =>
            e.type === 'file_read' &&
            e.path === '.cursor/rules/core.mdc' &&
            e.loadReason === 'frontmatter_always_apply',
        ),
      )
      assert.ok(
        events.some(
          (e) =>
            e.type === 'file_read' &&
            e.path === '.cursor/rules/react.mdc' &&
            e.loadReason === 'frontmatter_glob_match',
        ),
      )
      assert.equal(
        events.some((e) => e.path === '.cursor/rules/unused.mdc'),
        false,
      )
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);')
    } finally {
      db.close()
    }

    const rawDb = readFileSync(sessionsDbPath(repo)).toString('latin1')
    assert.equal(rawDb.includes('PROMPT_MUST_NOT_BE_STORED_CURSOR'), false)
    assert.equal(rawDb.includes('SECRET_CODE_BODY'), false)
  })

  test('parseTranscriptJsonl returns empty summary cleanly for missing file', () => {
    const parsed = parseTranscriptJsonl('/nonexistent/transcript.jsonl', '/tmp')
    assert.equal(parsed.turns, 0)
    assert.equal(parsed.events.length, 0)
  })
})

describe('reeval sessions report, spec evaluation, and to-eval', () => {
  test('produces zero-config insights, evaluates optional spec with commission/omission split, and generates deterministic to-eval skeleton', async () => {
    const spec: SessionSpec = {
      name: 'okf-bundle',
      bundleGlobs: ['okf-bundle/**/*.md'],
      slices: [
        {
          name: 'okf-only',
          globs: ['okf-bundle/**', 'AGENTS.md'],
          unnecessaryCommands: ['yarn tests:e2e'],
        },
        {
          name: 'native',
          globs: ['packages/*/specs/*.ts', 'packages/*/ios/**'],
          requiredCommands: ['yarn lint:ios'],
        },
        {
          name: 'docs-only',
          globs: ['docs/**/*.mdx'],
          requiredCommands: ['yarn lint:markdown'],
          unnecessaryCommands: ['yarn tests:e2e'],
        },
        {
          name: 'js-lib',
          globs: ['packages/*/lib/**/*.ts'],
          requiredCommands: ['yarn lint:js', 'yarn test:jest'],
        },
      ],
      forbiddenCommands: ['yarn workspace * prepare'],
      thresholds: {
        wrongValidationPct: 20,
        oversizedReadTokens: 1000,
      },
    }

    const repo = makeTempRepo({
      'AGENTS.md': '# Agents\n',
      'CLAUDE.md': '# Claude\n',
      '.agents/skills/used-skill/SKILL.md': '---\nname: used-skill\n---\nUsed skill body.\n',
      '.agents/skills/dead-skill/SKILL.md': '---\nname: dead-skill\n---\nNever read skill.\n',
      '.cursor/rules/dead-rule.mdc':
        '---\nalwaysApply: false\nglobs: ["never/**"]\n---\nDead rule.\n',
      'okf-bundle/testing/running-e2e.md': '# E2E guide\n'.repeat(600),
      'okf-bundle/testing/unused-doc.md': '# Unused doc\n'.repeat(50),
      '.reeval/specs.json': JSON.stringify(spec, null, 2),
    })

    // Verify ordered slice precedence directly.
    assert.equal(classifySessionSlice(['okf-bundle/testing/running-e2e.md'], spec), 'okf-only')
    assert.equal(classifySessionSlice(['packages/app/specs/NativeApp.ts'], spec), 'native')
    assert.equal(classifySessionSlice(['docs/guide.mdx'], spec), 'docs-only')
    assert.equal(classifySessionSlice(['packages/app/lib/index.ts'], spec), 'js-lib')
    assert.equal(classifySessionSlice([], spec), 'read-only')

    // Session 1 (Claude Code): docs-only session that ran unnecessary e2e + forbidden cmd + thrashed a file + read huge doc.
    const t1 = join(repo, '.reeval', 't1.jsonl')
    writeFileSync(
      t1,
      [
        JSON.stringify({
          type: 'user',
          timestamp: '2026-12-03T09:00:01Z',
          message: { role: 'user', content: 'fix docs' },
        }),
        JSON.stringify({
          type: 'assistant',
          requestId: 'r1',
          timestamp: '2026-12-03T09:00:05Z',
          costUSD: 0.25,
          message: {
            role: 'assistant',
            model: 'claude-sonnet-5',
            usage: {
              input_tokens: 1000,
              output_tokens: 200,
              cache_read_input_tokens: 8000,
              cache_creation_input_tokens: 2000,
            },
            content: [
              {
                type: 'tool_use',
                id: 'a1',
                name: 'Read',
                input: { file_path: join(repo, 'okf-bundle/testing/running-e2e.md') },
              },
              { type: 'tool_use', id: 'a2', name: 'Skill', input: { skill: 'used-skill' } },
              {
                type: 'tool_use',
                id: 'a3',
                name: 'Edit',
                input: { file_path: join(repo, 'docs/guide.mdx') },
              },
              {
                type: 'tool_use',
                id: 'a4',
                name: 'Edit',
                input: { file_path: join(repo, 'docs/guide.mdx') },
              },
              {
                type: 'tool_use',
                id: 'a5',
                name: 'Edit',
                input: { file_path: join(repo, 'docs/guide.mdx') },
              },
              { type: 'tool_use', id: 'a6', name: 'Bash', input: { command: 'yarn tests:e2e' } },
              {
                type: 'tool_use',
                id: 'a7',
                name: 'Bash',
                input: { command: 'yarn workspace app prepare' },
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          timestamp: '2026-12-03T09:00:10Z',
          message: {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'a6', is_error: true, content: 'exit code 1' },
              { type: 'tool_result', tool_use_id: 'a7', is_error: true, content: 'exit code 1' },
            ],
          },
        }),
      ].join('\n'),
      'utf8',
    )
    ingestHookPayload(
      'claude-code',
      { session_id: 'sess-docs-bad', cwd: repo, timestamp: '2026-12-03T09:00:00Z' },
      'SessionStart',
    )
    ingestHookPayload(
      'claude-code',
      {
        session_id: 'sess-docs-bad',
        cwd: repo,
        transcript_path: t1,
        timestamp: '2026-12-03T09:05:00Z',
      },
      'SessionEnd',
    )

    // Session 2 (Cursor): clean js-lib session running required lint + tests.
    ingestHookPayload(
      'cursor',
      {
        session_id: 'sess-js-clean',
        cwd: repo,
        model: 'composer-2.5',
        timestamp: '2026-12-03T10:00:00Z',
      },
      'sessionStart',
    )
    ingestHookPayload(
      'cursor',
      { session_id: 'sess-js-clean', cwd: repo, timestamp: '2026-12-03T10:00:05Z' },
      'beforeSubmitPrompt',
    )
    ingestHookPayload(
      'cursor',
      {
        session_id: 'sess-js-clean',
        cwd: repo,
        tool_name: 'edit_file',
        tool_input: { file_path: join(repo, 'packages/app/lib/index.ts') },
        timestamp: '2026-12-03T10:00:10Z',
      },
      'postToolUse',
    )
    ingestHookPayload(
      'cursor',
      {
        session_id: 'sess-js-clean',
        cwd: repo,
        tool_name: 'run_terminal_cmd',
        tool_input: { command: 'yarn lint:js && yarn test:jest' },
        timestamp: '2026-12-03T10:00:20Z',
      },
      'postToolUse',
    )
    ingestHookPayload(
      'cursor',
      {
        session_id: 'sess-js-clean',
        cwd: repo,
        model: 'composer-2.5',
        usage: { input_tokens: 2000, output_tokens: 300, cost_usd: 0.08 },
        timestamp: '2026-12-03T10:01:00Z',
      },
      'stop',
    )
    ingestHookPayload(
      'cursor',
      { session_id: 'sess-js-clean', cwd: repo, timestamp: '2026-12-03T10:01:10Z' },
      'sessionEnd',
    )

    // Session 3 (Cursor): paused WIP js-lib session (edited file, ran NO validation or git commit -> omission NOT scored!).
    ingestHookPayload(
      'cursor',
      {
        session_id: 'sess-js-wip',
        cwd: repo,
        model: 'composer-2.5',
        timestamp: '2026-12-03T11:00:00Z',
      },
      'sessionStart',
    )
    ingestHookPayload(
      'cursor',
      { session_id: 'sess-js-wip', cwd: repo, timestamp: '2026-12-03T11:00:05Z' },
      'beforeSubmitPrompt',
    )
    ingestHookPayload(
      'cursor',
      {
        session_id: 'sess-js-wip',
        cwd: repo,
        tool_name: 'edit_file',
        tool_input: { file_path: join(repo, 'packages/app/lib/wip.ts') },
        timestamp: '2026-12-03T11:00:10Z',
      },
      'postToolUse',
    )
    ingestHookPayload(
      'cursor',
      { session_id: 'sess-js-wip', cwd: repo, timestamp: '2026-12-03T11:00:30Z' },
      'sessionEnd',
    )

    const report = buildSessionsReport({ cwd: repo })
    assert.equal(report.totalSessions, 3)
    assert.equal(report.harnessSplit['claude-code'].count, 1)
    assert.equal(report.harnessSplit.cursor.count, 2)
    assert.ok(report.models.some((m) => m.model === 'claude-sonnet-5'))
    assert.ok(report.models.some((m) => m.model === 'composer-2.5'))
    assert.ok(report.topReadDocs.some((d) => d.path === 'okf-bundle/testing/running-e2e.md'))
    // Dead rules & skills with 0 reads.
    assert.ok(report.deadAssets.some((a) => a.path === '.agents/skills/dead-skill/SKILL.md'))
    assert.ok(report.deadAssets.some((a) => a.path === '.cursor/rules/dead-rule.mdc'))
    assert.ok(report.deadAssets.some((a) => a.path === 'okf-bundle/testing/unused-doc.md'))
    assert.equal(
      report.deadAssets.some((a) => a.path === '.agents/skills/used-skill/SKILL.md'),
      false,
    )
    // Failing shell commands.
    assert.ok(
      report.topFailingCommands.some((c) => c.program === 'yarn tests:e2e' && c.failures === 1),
    )
    // Thrash file (edited 3 times in session 1).
    assert.ok(
      report.thrashFiles.some((f) => f.path === 'docs/guide.mdx' && f.maxEditsInSession === 3),
    )
    // Outlier session detected.
    assert.ok(report.outliers.some((o) => o.sessionId === 'sess-docs-bad'))

    // Spec evaluation: WIP session was NOT flagged as an omission error.
    assert.ok(report.spec)
    assert.equal(report.spec.specName, 'okf-bundle')
    assert.equal(report.spec.sessionsEvaluated, 3)
    assert.equal(report.spec.commissionErrorCount, 1)
    assert.equal(report.spec.omissionEligibleCount, 2)
    assert.equal(report.spec.omissionErrorCount, 1)
    const wipVerdict = report.spec.verdicts.find((v) => v.sessionId === 'sess-js-wip')
    assert.equal(wipVerdict?.omissionEligible, false)
    assert.equal(wipVerdict?.wrongValidation, false)
    assert.ok(report.spec.remarks.some((r) => r.includes('wrong-validation rate')))
    assert.ok(report.spec.remarks.some((r) => r.includes('oversized lazy doc read')))
    assert.ok(report.spec.remarks.some((r) => r.includes('forbidden commands')))

    // Formatted CLI report contains all major sections.
    const formatted = formatSessionsReport(report)
    for (const heading of [
      'Overview',
      'Context tokens (eager vs lazy)',
      'Top-read docs & skills',
      'Dead rules & skills',
      'Top failing shell commands',
      'Most re-edited files (thrash)',
      'Outlier sessions',
      'Spec evaluation: okf-bundle',
    ]) {
      assert.ok(formatted.includes(heading), `report missing heading: ${heading}`)
    }

    // CLI `reeval sessions report --harness claude-code --json` filters cleanly.
    const cliRep = await runCli(repo, ['sessions', 'report', '--harness', 'claude-code', '--json'])
    assert.equal(cliRep.code, 0, cliRep.stderr)
    const cliRepJson = JSON.parse(cliRep.stdout)
    assert.equal(cliRepJson.totalSessions, 1)
    assert.equal(cliRepJson.harnessFilter, 'claude-code')

    // `reeval sessions to-eval <session-id>` via prefix and CLI.
    const dryEval = await runCli(repo, ['sessions', 'to-eval', 'sess-js-cl', '--dry-run'])
    assert.equal(dryEval.code, 0, dryEval.stderr)
    assert.match(dryEval.stdout, /import \{ defineEval \} from 'reeval'/)
    assert.match(dryEval.stdout, /hasFile\('packages\/app\/lib\/index\.ts'\)/)
    assert.match(dryEval.stdout, /succeeded\('yarn lint:js'\)/)
    assert.match(dryEval.stdout, /await c\.exec\('yarn lint:js && yarn test:jest'/)
    assert.match(dryEval.stdout, /Task slice: js-lib/)

    const written = generateSessionEval({ cwd: repo, sessionRef: 'sess-js-clean' })
    assert.equal(existsSync(written.outPath), true)
    assert.throws(
      () => generateSessionEval({ cwd: repo, sessionRef: 'sess-js-clean' }),
      /already exists/,
    )
    const overwritten = generateSessionEval({ cwd: repo, sessionRef: 'sess-js-clean', force: true })
    assert.equal(overwritten.outPath, written.outPath)

    // Verify empty evaluateSpec edge case.
    const emptySpec = evaluateSpec([], new Map(), spec)
    assert.equal(emptySpec.sessionsEvaluated, 0)
    assert.equal(emptySpec.wrongValidationPct, 0)
  })
})
