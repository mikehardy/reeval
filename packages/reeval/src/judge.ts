// `reeval/judge`: judge helpers and types. Models are `'provider/model'` strings or AI SDK
// decision model objects, e.g. `openai.decisionModel('…')`.
import type { FakeExplainModel, FakeJudgeModel } from './types.ts'

/**
 * A judge that returns `score` without calling a model, for tests and dry runs, and `answer` to a
 * judge grader with `answers`. Either can be a function of the state the judge would see (per
 * group, eval or grader; the config takes a number).
 */
export const fakeJudge = ({
  score = 1,
  answer,
}: {
  score?: FakeJudgeModel['score']
  answer?: FakeJudgeModel['answer']
} = {}): FakeJudgeModel => ({
  kind: 'fake-judge',
  score,
  ...(answer !== undefined ? { answer } : {}),
})

/**
 * An explanation model for tests: `reeval explain` gets `output` (or `output(digest)`) back as the
 * model's structured answer, each `pairwise: true` question pass gets `vote` (a fixed `'A'`, `'B'`
 * or `'tie'`, `{ pick, reasoning? }`, a function of the blinded pair, or `{ error }`), and each
 * freeform question gets `answer` (its text, `{ answer, citations? }`, a function of the eval
 * context and query source, or `{ error }`), through the same runner and validation as a real one.
 */
export const fakeExplain = ({
  output,
  vote,
  answer,
}: Pick<FakeExplainModel, 'output' | 'vote' | 'answer'>): FakeExplainModel => ({
  kind: 'fake-explain',
  ...(output !== undefined ? { output } : {}),
  ...(vote !== undefined ? { vote } : {}),
  ...(answer !== undefined ? { answer } : {}),
})

export { RECOMMENDED_JUDGE_MODEL } from './judge/index.ts'
export type {
  ConfigJudgeOptions,
  ExplainConfig,
  FakeAnswer,
  FakeExplainModel,
  FakeJudgeModel,
  FakePairInput,
  FakePick,
  FakeQuestionInput,
  FakeVote,
  JudgeArtifactRef,
  JudgeInputs,
  JudgeModel,
  JudgeOptions,
  JudgeState,
} from './types.ts'
