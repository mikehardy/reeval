// The questions option's plain-data contract: eval-level report-only questions, each either a
// plain string or `{ question, pairwise?: true, model? }`.
import { z } from 'zod'
import type { NonCompareQuestion, Question } from '../types.ts'
import { type Assert, closest, nonEmpty, type Same } from './shared.ts'

/** Evaluation models score yes/no questions only, so they can't answer a question. */
export const isEvaluationModel = (model: string) => model.startsWith('typesafe-ai/')

const questionModelSchema = z
  .string()
  .refine((m) => m.includes('/'), { params: { provider: true } })
  .refine((m) => !isEvaluationModel(m), { params: { evaluation: true } })

export const nonCompareQuestionObjectSchema = z.strictObject({
  question: nonEmpty(),
  model: questionModelSchema.optional(),
})

export const questionObjectSchema = z.strictObject({
  question: nonEmpty(),
  pairwise: z.literal(true).optional(),
  model: questionModelSchema.optional(),
})

export const nonCompareQuestionSchema = z.union([nonEmpty(), nonCompareQuestionObjectSchema])
export const questionSchema = z.union([nonEmpty(), questionObjectSchema])

/** The question text of a string or object question entry. */
export const questionText = (q: Question | NonCompareQuestion): string =>
  typeof q === 'string' ? q : q.question

/** Normalizes a string or object question entry to its object form. */
export const normalizeQuestion = (
  q: Question | NonCompareQuestion,
): { question: string; pairwise?: true; model?: string } =>
  typeof q === 'string' ? { question: q } : q

/** The first item a list holds twice. */
const twice = (items: unknown[]) => items.find((k, i) => items.indexOf(k) !== i)

export const questionsSchema = z.array(questionSchema).superRefine((list, ctx) => {
  if (twice(list.map(questionText)) !== undefined) {
    ctx.addIssue({ code: 'custom', message: 'twice' })
  }
})

export type _SameAsSchema = [
  Assert<Same<z.infer<typeof questionSchema>, Question>>,
  Assert<Same<z.infer<typeof nonCompareQuestionSchema>, NonCompareQuestion>>,
]

const QUESTION_EXAMPLE = `questions: ['How did the agent find the failing test?']`
const QUESTION_SHAPE = `a non-empty string or { question, pairwise?: true, model? }`
const QUESTION_KEYS = Object.keys(questionObjectSchema.shape)

const REMOVED_INPUT_KEYS = new Set([
  'across',
  'choices',
  'state',
  'artifacts',
  'task',
  'output',
  'files',
  'diff',
  'trajectory',
  'turns',
  'checks',
  'observations',
  'contents',
])

const describe = (value: unknown) => {
  if (Array.isArray(value)) return `a list of ${value.length}`
  if (typeof value === 'object' && value !== null) {
    const keys = Object.keys(value)
    return keys.length ? `an object with ${keys.map((k) => `"${k}"`).join(', ')}` : 'an object'
  }
  return JSON.stringify(value) ?? String(value)
}

function questionProblem(item: unknown, where: string): string {
  if (typeof item === 'string') {
    return `questions in ${where} has an empty question string, e.g. ${QUESTION_EXAMPLE}.`
  }
  if (typeof item !== 'object' || item === null || Array.isArray(item)) {
    return `questions in ${where} takes ${QUESTION_SHAPE} (got ${describe(item)}), e.g. ${QUESTION_EXAMPLE}.`
  }
  const unknown = Object.keys(item).filter((k) => !QUESTION_KEYS.includes(k))
  if (unknown.length) {
    const first = unknown[0] as string
    if (first === 'across') {
      return `questions in ${where} does not accept "across". Use pairwise: true on a compare eval for blinded pairwise comparison.`
    }
    if (first === 'choices') {
      return `questions in ${where} does not accept "choices". Use a judge() grader with answers for per-trial classification, or a freeform question.`
    }
    if (REMOVED_INPUT_KEYS.has(first)) {
      return `questions in ${where} does not accept "${first}": eval-level questions inspect diffs, transcripts, files and graders on demand with tools.`
    }
    const hint = closest(first, QUESTION_KEYS)
    return `questions in ${where} takes ${QUESTION_SHAPE} (got ${unknown.map((k) => `"${k}"`).join(', ')}).${hint ? ` Did you mean "${hint}"?` : ''}`
  }
  const { question, pairwise, model } = item as Record<string, unknown>
  if (!nonEmpty().safeParse(question).success) {
    return `questions in ${where} has an entry without its question${question === undefined ? '' : ` (got ${describe(question)})`}, e.g. { question: 'Which is cleaner?', pairwise: true }.`
  }
  const text = question as string
  if (pairwise !== undefined && pairwise !== true) {
    return `questions "${text}" in ${where}: pairwise must be true (or omitted) (got ${describe(pairwise)})`
  }
  if (typeof model === 'string' && isEvaluationModel(model)) {
    return `questions "${text}" in ${where} names ${model}, an evaluation model: it scores yes/no questions and can't answer a question. Use a language model, e.g. 'google/gemini-3.8-flash'.`
  }
  return `questions "${text}" in ${where}: model is a 'provider/model' string, e.g. 'google/gemini-3.8-flash' (got ${describe(model)})`
}

/** What's wrong with the `questions` option set in `where`, as one sentence, or undefined. */
export function questionsProblem(value: unknown, where: string): string | undefined {
  if (questionsSchema.safeParse(value).success) return undefined
  if (!Array.isArray(value)) {
    return `questions in ${where} is a list (got ${describe(value)}), e.g. ${QUESTION_EXAMPLE}.`
  }
  const bad = value.find((q) => !questionSchema.safeParse(q).success)
  if (bad !== undefined) return questionProblem(bad, where)
  return `questions in ${where} asks "${twice((value as Question[]).map(questionText))}" twice. Ask each question once.`
}
