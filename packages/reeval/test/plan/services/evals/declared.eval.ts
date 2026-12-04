import { defineEval } from 'reeval'
import { db, payments } from './services.ts'

export default defineEval({ services: [payments, db], task: async () => {} })
