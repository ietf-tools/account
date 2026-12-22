import type { FastifyReply } from 'fastify'

/**
 * Reading a message off a caught value.
 *
 * Every `catch` here receives an `unknown` — the thrown thing can be one of our
 * own error classes, a DOMException from `fetch`, or anything a dependency chose
 * to throw. The routes narrow to the error classes they handle and rethrow the
 * rest; this is for the handful of places that only want to *log* or forward the
 * message and shouldn't care which it was.
 */
export function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message
  }
  return String(err)
}

/**
 * Refuse with a message the SPA will actually show. @fastify/sensible's helpers
 * (`reply.badRequest(text)`) put the text under `message` and the status name
 * ("Bad Request") under `error` — and the pages read `error` first. This puts the
 * text under both.
 */
export function replyError(reply: FastifyReply, status: number, message: string): FastifyReply {
  return reply.code(status).send({ error: message, message })
}
