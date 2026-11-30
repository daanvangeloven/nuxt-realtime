export interface Verdict {
  allowed: boolean
  reason?: string
}

// The slice of hookable's API used here; `callHookWith` hands over the registered functions.
export interface DecideHooks {
  callHookWith: (caller: (fns: Array<(...args: never[]) => unknown>, args: unknown[]) => unknown, name: never, ...args: unknown[]) => unknown
}

/**
 * Composes every hook registered under a gate name into one verdict. Each hook runs with its
 * OWN copy of the context and votes, so a later hook can never undo an earlier one's deny:
 * any deny wins, else any allow, else `defaultAllow`. A hook votes by calling `ctx.deny(reason)`,
 * setting `ctx.allow = false` / `true`, or by abstaining. A throwing hook is a deny.
 */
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
        // A registered hook that throws is a bug in the host app: fail closed.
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
