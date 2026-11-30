export interface Verdict {
  allowed: boolean
  reason?: string
}

export interface DecideHooks {
  callHookWith: (caller: (fns: Array<(...args: never[]) => unknown>, args: unknown[]) => unknown, name: never, ...args: unknown[]) => unknown
}

// Each hook votes on its own ctx copy, so none can undo another's deny. Any deny wins, else
// any allow, else `defaultAllow`. A throwing hook denies.
export async function decide(
  hooks: DecideHooks,
  name: string,
  baseCtx: object,
  defaultAllow: boolean,
  logger: { error: (...args: unknown[]) => void },
): Promise<Verdict> {
  let denied = false
  let allowed = false
  let reason: string | undefined

  await hooks.callHookWith(async (fns, args) => {
    for (const fn of fns) {
      const ctx = {
        ...(args[0] as object),
        allow: undefined as boolean | undefined,
        deny(why?: string) {
          denied = true
          reason ??= why
        },
      }
      try {
        await (fn as (c: typeof ctx) => unknown)(ctx)
      }
      catch (error) {
        logger.error(`${name} hook failed:`, error)
        denied = true
        reason ??= 'Hook error'
        continue
      }
      if (ctx.allow === false) denied = true
      else if (ctx.allow === true) allowed = true
    }
  }, name as never, baseCtx)

  if (denied) return { allowed: false, reason }
  return { allowed: allowed || defaultAllow }
}
