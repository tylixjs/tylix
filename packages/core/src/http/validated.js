import { validateAsync } from '@tylix/shared/validation'

// Shared across packages (Symbol.for): the CLI finds a route's schema on its
// middleware without importing anything from here, and prints its rules in
// app/types/api.rules.json for `form signup from POST /api/signup`.
export const VALIDATION_MARK = Symbol.for('tylix.validation')

/**
 * Route middleware that checks the JSON body against a schema before the
 * handler runs:
 *
 *   router.post('/api/signup', validated(signupSchema), async (req, res) => {
 *     await User.create(req.body)   // only the schema's fields, checked
 *   })
 *
 * A body that fails gets 422 { errors: { field: [message] } } and the
 * handler never runs. One that passes replaces req.body with the checked
 * data (only the fields the schema declares). Asynchronous rules (unique())
 * work. A .tyx form can take its fields and rules from the route:
 * `form signup from POST /api/signup`.
 */
export function validated(schema) {
  if (schema === null || typeof schema !== 'object') throw new TypeError('validated(schema) needs a schema object, like { email: [required, isEmail] }.')
  const middleware = async (req, res, next) => {
    const result = await validateAsync(req.body ?? {}, schema)
    if (!result.valid) return res.status(422).json({ errors: result.errors })
    req.body = result.data
    return next()
  }
  Object.defineProperty(middleware, VALIDATION_MARK, { value: schema })
  return middleware
}
