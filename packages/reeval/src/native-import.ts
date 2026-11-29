// Loads a TypeScript file with the runtime's own import() where it strips types (Bun, Node 22.18+),
// falling back to jiti for what it can't load: syntax that needs a transform, extensionless
// imports, CommonJS globals, TypeScript under node_modules.

import * as nodeModule from 'node:module'
import { pathToFileURL } from 'node:url'
import { ownModules } from './jiti.ts'
import { COMPILED, PREVIEW } from './root.ts'

function nodeStripsTypes(): boolean {
  const [major = 0, minor = 0] = process.versions.node.split('.').map(Number)
  return major > 23 || (major === 23 && minor >= 6) || (major === 22 && minor >= 18)
}

const NATIVE =
  process.env.REEVAL_NATIVE_TS !== '0' && (Boolean(process.versions.bun) || nodeStripsTypes())

const FALLBACK_CODES = new Set([
  'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX',
  'ERR_INVALID_TYPESCRIPT_SYNTAX',
  'ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING',
  'ERR_MODULE_NOT_FOUND',
  'ERR_UNSUPPORTED_DIR_IMPORT',
  'ERR_UNKNOWN_FILE_EXTENSION',
  'ERR_REQUIRE_ESM',
])

function fallsBack(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = (error as { code?: unknown }).code
  if (typeof code === 'string') return FALLBACK_CODES.has(code)
  // A type-only import Node didn't strip, `require` or `__dirname` in a file Node loaded as ESM.
  return error instanceof SyntaxError || error instanceof ReferenceError
}

const SCHEME = 'reeval-own:'
let hooked: Promise<void> | undefined

/**
 * Compiled or a preview build, a file's imports of reeval get this reeval's own modules, as
 * `reevalJiti`'s `virtualModules` give them.
 */
function hookOwnModules(): Promise<void> {
  hooked ??= (async () => {
    if (!COMPILED && !PREVIEW) return
    const modules = await ownModules()
    const bun = (globalThis as { Bun?: { plugin: (plugin: unknown) => void } }).Bun
    if (bun) {
      bun.plugin({
        name: 'reeval-own-modules',
        setup(build: { module: (id: string, load: () => unknown) => void }) {
          for (const [id, exports] of Object.entries(modules))
            build.module(id, () => ({ exports, loader: 'object' }))
        },
      })
      return
    }
    ;(globalThis as Record<string, unknown>).__reevalOwnModules = modules
    nodeModule.registerHooks({
      resolve(specifier, context, next) {
        if (specifier in modules) return { url: SCHEME + specifier, shortCircuit: true }
        return next(specifier, context)
      },
      load(url, context, next) {
        if (!url.startsWith(SCHEME)) return next(url, context)
        const id = url.slice(SCHEME.length)
        const names = Object.keys(modules[id] as object).filter((name) => name !== 'default')
        const source = [
          `const m = globalThis.__reevalOwnModules[${JSON.stringify(id)}]`,
          `export const { ${names.join(', ')} } = m`,
          'default' in (modules[id] as object) ? 'export default m.default' : '',
        ].join('\n')
        return { format: 'module', source, shortCircuit: true }
      },
    })
  })()
  return hooked
}

/**
 * Imports `file` natively where the runtime strips types, else through `fallback`. `fresh` adds a
 * query so a second import in this process evaluates the file again.
 */
export async function importTs(
  file: string,
  fallback: () => Promise<unknown>,
  fresh = false,
): Promise<unknown> {
  if (!NATIVE) return fallback()
  await hookOwnModules()
  const url = pathToFileURL(file)
  if (fresh) url.search = `?reeval=${Date.now()}`
  try {
    return await import(url.href)
  } catch (error) {
    if (!fallsBack(error)) throw error
    if (process.env.REEVAL_NATIVE_TS_DEBUG)
      process.stderr.write(`reeval: native import of ${file} fell back to jiti: ${error}\n`)
    return fallback()
  }
}
