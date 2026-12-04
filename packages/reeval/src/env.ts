import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseEnv } from 'node:util'
import { pinStartEnv } from './startup.ts'
import { withoutBom } from './text.ts'

/**
 * Security-sensitive opt-in flags that must come from the caller's process environment, never from
 * a repository's `.env` or `.env.local` file.
 */
const ENV_FILE_BLOCKLIST = new Set(['REEVAL_ALLOW_HOST_SANDBOX'])

/**
 * Loads .env.local, then .env, from the config file's directory (the current one only without a
 * config), so `reeval run` from a subdirectory reads the project's. Neither overrides a variable
 * that's already set, so the environment wins over .env.local, which wins over .env. Returns the
 * files it read.
 */
export function loadEnvFiles(configPath: string | undefined): string[] {
  const dir = configPath ? dirname(configPath) : resolve('.')
  const read: string[] = []
  for (const name of ['.env.local', '.env']) {
    const path = join(dir, name)
    if (!existsSync(path)) continue
    for (const [key, value] of Object.entries(parseEnv(withoutBom(readFileSync(path, 'utf8'))))) {
      if (ENV_FILE_BLOCKLIST.has(key)) continue
      process.env[key] ??= value
    }
    read.push(path)
  }
  pinStartEnv()
  return read
}

/** `CI` is set to anything but `false`: records by default, forbids `.only`, names CI authors. */
export const inCI = (env: NodeJS.ProcessEnv = process.env): boolean =>
  !!env.CI && env.CI !== 'false'
