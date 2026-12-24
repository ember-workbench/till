// @till-ts/node/hono: fill the public config of the Ember app in each HTML response that has the
// till-public tag (inject mode).
//
//   app.use(tillPublic(env))
import { injectPublicResponse } from './index.js'

interface Context {
  get res(): Response
  set res(response: Response | undefined)
}

/** Hono middleware. */
export function tillPublic(env: object) {
  return async (c: Context, next: () => Promise<void>) => {
    await next()
    const response = await injectPublicResponse(c.res, env)
    if (response === c.res) return
    // Hono copies the headers of the old response, and so its length, when there is one.
    c.res = undefined
    c.res = response
  }
}
