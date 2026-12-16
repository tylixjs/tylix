import type { RuleFn } from '@tylix/shared/validation'

export declare const VALIDATION_MARK: unique symbol

/**
 * Route middleware: checks the JSON body against `schema`, answers 422
 * { errors } when it fails, else replaces req.body with the checked data.
 * A .tyx form can take its rules from the route (`form signup from POST /api/signup`).
 */
export declare function validated(
  schema: Record<string, RuleFn[]>,
): (req: any, res: any, next: () => unknown) => Promise<unknown>
