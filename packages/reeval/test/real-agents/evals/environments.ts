import { defineEnvironment } from 'reeval'

/** Empty baseline for the house-greeting compare. */
export const plain = defineEnvironment('plain', {})

/** The house-greeting skill, layered on `plain` before compare runs the two apart. */
export const withHouseGreeting = plain.extend('with-house-greeting', ({ skill }) => ({
  skills: [skill.local('../skills/house-greeting')],
}))

/**
 * The key an app the agent builds would call Gemini with. Brokered: the sandbox holds a
 * placeholder, which the gateway swaps for the key only on HTTPS requests to Gemini's API.
 */
export const genkit = defineEnvironment('genkit', ({ secret }) => ({
  env: {
    GOOGLE_GENAI_API_KEY: secret.fromEnv('GOOGLE_GENERATIVE_AI_API_KEY', {
      hosts: secret.hosts.gemini,
    }),
    GEMINI_API_KEY: secret.fromEnv('GOOGLE_GENERATIVE_AI_API_KEY', { hosts: secret.hosts.gemini }),
  },
}))
