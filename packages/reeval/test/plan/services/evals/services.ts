import { defineService } from 'reeval'

export const payments = defineService('payments', { image: 'node:22-slim', port: 8080 })
export const db = defineService('db', { image: 'postgres:16', port: 5432 })
