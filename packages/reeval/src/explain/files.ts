// Where explanations live. The cache, `.reeval/explain/<key>.json`, is gitignored and always written.
// A saved explanation is two new files in the run's history folder, `<run>/explain/<stamp>_<author>_
// <hash8>.{json,md}`, written create-only: the record is never touched, so two teammates who save
// never conflict.
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { HistoryError, runDir } from '../history/files.ts'
import { fromCwd } from '../ids.ts'
import { countSecrets, findSecretsInJson } from '../redact.ts'
import { fileInside } from '../studio/source.ts'
import type { ExplainEntry, Explanation } from '../view/explain.ts'
import { parsedExplanation } from '../view/explain-schema.ts'
import { NewerSchemaError } from '../view/record.ts'

export const explainCacheDir = (root: string) => join(root, '.reeval', 'explain')
export const savedExplainDir = (historyDir: string, runId: string) =>
  join(runDir(historyDir, runId), 'explain')

const warned = new Set<string>()

/**
 * An explanation file's `text` as this reeval reads it; null if it isn't an explanation, or (with a
 * warning, once per file) is newer or doesn't fit `Explanation`.
 */
export const readExplainText = (text: string, file: string): Explanation | null => {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  if ((value as { kind?: unknown } | null)?.kind !== 'reeval-explain') return null
  try {
    return parsedExplanation(value, fromCwd(file))
  } catch (error) {
    if (!warned.has(file)) {
      warned.add(file)
      const why =
        error instanceof NewerSchemaError
          ? `${fromCwd(file)}: ${error.reason}`
          : `${(error as Error).message}, so this reeval can't read it`
      process.stderr.write(`warning: skipped ${why}\n`)
    }
    return null
  }
}

/** The cached explanation for `key`; a failed run summary (one with `error`) is a miss. */
export async function readCached(root: string, key: string): Promise<Explanation | null> {
  const file = join(explainCacheDir(root), `${key}.json`)
  const text = await readFile(file, 'utf8').catch(() => null)
  const doc = text === null ? null : readExplainText(text, file)
  return doc?.error === undefined ? doc : null
}

export async function writeCached(root: string, key: string, doc: Explanation): Promise<string> {
  const dir = explainCacheDir(root)
  await mkdir(dir, { recursive: true })
  const path = join(dir, `${key}.json`)
  const tmp = `${path}.${process.pid}.tmp`
  await writeFile(tmp, `${JSON.stringify(doc, null, 2)}\n`)
  await rename(tmp, path)
  return path
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'unknown'

/** `20260926T104633Z`: the UTC second the explanation was made. */
const stamp = (iso: string) => iso.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')

/**
 * Writes the saved pair under the run's `explain/` folder, create-only. Refuses (and writes
 * nothing) when either file exists or when the text looks like it holds a secret.
 */
export async function saveExplanation(
  historyDir: string,
  doc: Explanation,
  key: string,
  markdown: string,
): Promise<string[]> {
  const json = `${JSON.stringify(doc, null, 2)}\n`
  if (findSecretsInJson(json).length > 0 || countSecrets(markdown) > 0) {
    throw new HistoryError(
      'Refusing to save the explanation: it looks like it contains a secret. Check it with reeval explain --json.',
    )
  }
  const dir = savedExplainDir(historyDir, doc.anchor)
  await mkdir(dir, { recursive: true })
  const name = `${stamp(doc.createdAt)}_${slug(doc.author)}_${key.slice(0, 8)}`
  const paths = [join(dir, `${name}.json`), join(dir, `${name}.md`)]
  const written: string[] = []
  try {
    await writeFile(paths[0] as string, json, { flag: 'wx' })
    written.push(paths[0] as string)
    await writeFile(paths[1] as string, markdown, { flag: 'wx' })
    written.push(paths[1] as string)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new HistoryError(
        `${name} is already saved for ${doc.anchor}. Saved explanations are never rewritten.`,
      )
    }
    throw error
  }
  return written
}

/**
 * Saved explanations of a run (newest first by name), and cached ones anchored on it when asked. A
 * saved one is read only from inside the run's own folder, so a symlinked run folder lists none.
 */
export async function listExplanations(
  root: string,
  historyDirs: string[],
  runId: string,
  withCache: boolean,
): Promise<ExplainEntry[]> {
  const entries: ExplainEntry[] = []
  for (const dir of historyDirs) {
    const folder = savedExplainDir(dir, runId)
    const names = (await readdir(folder).catch((): string[] => [])).filter((n) =>
      n.endsWith('.json'),
    )
    for (const name of names.sort().reverse()) {
      const file = join(folder, name)
      const real = await fileInside(dir, [runId, 'explain'], [name])
      if (!real) continue
      const doc = readExplainText(await readFile(real, 'utf8').catch(() => ''), file)
      if (doc) entries.push({ file: `explain/${name}`, source: 'saved', doc })
    }
    if (entries.length) break
  }
  if (withCache) {
    const cache = explainCacheDir(root)
    for (const name of await readdir(cache).catch((): string[] => [])) {
      if (!name.endsWith('.json')) continue
      const file = join(cache, name)
      const doc = readExplainText(await readFile(file, 'utf8').catch(() => ''), file)
      if (doc?.anchor === runId)
        entries.push({ file: `.reeval/explain/${name}`, source: 'cached', doc })
    }
  }
  return entries
}
