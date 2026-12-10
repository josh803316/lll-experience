import { createPinoLogger } from '@bogeychan/elysia-logger'
import type { AnyElysia } from 'elysia'
import * as util from 'util'

const isProductionMode = process.env.NODE_ENV === 'production'

util.inspect.defaultOptions = {
  depth: 5,
  maxArrayLength: 30,
  maxStringLength: 500,
  compact: isProductionMode,
  breakLength: 80,
}

export function useLogger(app: AnyElysia) {
  const logger = createPinoLogger({
    redact: {
      paths: [
        'body.password',
        'body.token',
        'headers.authorization',
        'headers.Authorization',
        'headers.x-admin-secret',
        'headers.X-Admin-Secret',
        'request.headers.authorization',
        'request.headers.Authorization',
        'request.headers.x-admin-secret',
        'request.headers.X-Admin-Secret',
      ],
      censor: '[Redacted]',
    },
    ...(isProductionMode
      ? {}
      : {
          transport: {
            target: 'pino-pretty',
            options: {
              colorize: true,
              singleLine: false,
              translateTime: 'HH:MM:ss.l',
              ignore: 'pid,hostname',
              level: 'debug',
            },
          },
        }),
    level: isProductionMode ? 'info' : 'debug',
  })

  console.log = (...args: unknown[]) => {
    logger.info(args.map((a) => (typeof a === 'object' ? util.inspect(a) : a)).join(' '))
  }
  console.debug = (...args: unknown[]) => {
    logger.debug(args.map((a) => (typeof a === 'object' ? util.inspect(a) : a)).join(' '))
  }
  console.error = (...args: unknown[]) => {
    logger.error(args.map((a) => (typeof a === 'object' ? util.inspect(a) : a)).join(' '))
  }
  console.warn = (...args: unknown[]) => {
    logger.warn(args.map((a) => (typeof a === 'object' ? util.inspect(a) : a)).join(' '))
  }

  // logger.into({ autoLogging }) uses Elysia 1 lifecycle APIs.
  app.decorate('logger', logger)
  return logger
}
