// Compile-time checks of `questions` and `judge` options, run by `pnpm typecheck`
// (`tsc -p test/types`). Each `@ts-expect-error` fails the build if the line below it compiles.
import {
  defineEnvironment,
  type EvalOptions,
  type NonCompareQuestion,
  type Question,
} from '../../src/index.ts'

export const compareQuestions: Question[] = [
  'Why did the failing trials miss the edge case?',
  { question: 'Which solution is cleaner?', pairwise: true },
  {
    question: 'Which approach uses fewer unnecessary edits?',
    pairwise: true,
    model: 'google/gemini-3.8-flash',
  },
  // @ts-expect-error across was removed in favor of pairwise: true
  { question: 'Which is cleaner?', across: 'environment' },
  // @ts-expect-error choices was removed in favor of graders
  { question: 'Which strategy?', choices: ['a', 'b'] },
  // @ts-expect-error trajectory input flag was removed; questions use tools on demand
  { question: 'How did it search?', trajectory: true },
]

export const nonCompareQuestions: NonCompareQuestion[] = [
  'Why did trials fail?',
  { question: 'Which files were edited most?', model: 'google/gemini-3.8-flash' },
  // @ts-expect-error pairwise: true requires compare
  { question: 'Which is cleaner?', pairwise: true },
]

export const compareEval: EvalOptions = {
  compare: { baseline: defineEnvironment('base', {}), variants: [defineEnvironment('skill', {})] },
  questions: [
    'What differed across variants?',
    { question: 'Which diff is cleaner?', pairwise: true },
  ],
}

export const nonCompareEval: EvalOptions = {
  // @ts-expect-error pairwise: true is a compile error without compare
  questions: ['Why did trials fail?', { question: 'Which is cleaner?', pairwise: true }],
}

export const removedQuestionConfig: EvalOptions = {
  // @ts-expect-error question config block was removed; use explain.model or per-question model
  question: { model: 'google/gemini-3.8-flash' },
}

export const options: EvalOptions = {
  // @ts-expect-error eval-level judge options set no inputs
  judge: { model: 'google/gemini-3.8-flash', diff: true },
}
