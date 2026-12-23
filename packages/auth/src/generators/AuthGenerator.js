import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeFile, detectLanguage } from '@tylix/shared'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const TEMPLATES_DIR = path.join(__dirname, 'templates')

function timestampSuffix(offsetMs = 0) {
  return new Date(Date.now() + offsetMs)
    .toISOString()
    .replace(/[-:.TZ]/g, '')
    .slice(0, 14)
}

// The migration that already creates `table`, whatever its timestamp, so
// running make:auth again (for example to regenerate the controller) never
// adds a second "create users table" migration.
async function findExistingMigration(migrationsDir, name) {
  let entries = []
  try {
    entries = await fs.readdir(migrationsDir)
  } catch {
    return null // no migrations folder yet
  }
  const pattern = new RegExp(`^\\d{14}_${name}\\.(js|ts)$`)
  const match = entries.filter((entry) => pattern.test(entry)).sort()[0]
  return match ? path.join(migrationsDir, match) : null
}

export class AuthGenerator {
  async generate(baseDir, { rust = false } = {}) {
    const results = {}
    const language = await detectLanguage(baseDir)
    const ext = language === 'typescript' ? 'ts' : 'js'
    const suffix = language === 'typescript' ? '-ts' : ''

    const read = (name) =>
      fs.readFile(path.join(TEMPLATES_DIR, `${name}${suffix}.tyx`), 'utf-8')

    // A Rust app (backend: 'rust') gets only the tables and the mail views:
    // its sign-up, login, sessions and mail are in the tylix crate, and its
    // welcome job is server/src/jobs/send_welcome_email.rs.
    if (!rust) {
      results.userModel = await writeFile(
        path.join(baseDir, 'app', 'models', `User.${ext}`),
        await read('user-model'),
        { overwrite: true },
      )

      // The user observer and the job it queues. Kept if they already exist
      // (make:auth may run again in an app whose own versions they are).
      const writeIfMissing = async (file, template) => {
        const existing = await fs.access(file).then(() => true, () => false)
        if (!existing) await writeFile(file, await read(template))
        return file
      }
      results.userObserver = await writeIfMissing(
        path.join(baseDir, 'app', 'observers', `UserObserver.${ext}`),
        'user-observer',
      )
      results.welcomeJob = await writeIfMissing(
        path.join(baseDir, 'app', 'jobs', `SendWelcomeEmail.${ext}`),
        'welcome-job',
      )

      // Server-side sessions (rotating refresh tokens, revocation, device
      // list). Replaces the RefreshToken model of apps generated before 1.5;
      // an existing RefreshToken file is left alone (nothing reads it now).
      results.sessionModel = await writeFile(
        path.join(baseDir, 'app', 'models', `AuthSession.${ext}`),
        await read('auth-session-model'),
        { overwrite: true },
      )

      // Social sign-in: which provider accounts belong to which user.
      results.oauthAccountModel = await writeFile(
        path.join(baseDir, 'app', 'models', `OAuthAccount.${ext}`),
        await read('oauth-account-model'),
        { overwrite: true },
      )

      results.passwordResetModel = await writeFile(
        path.join(baseDir, 'app', 'models', `PasswordReset.${ext}`),
        await read('password-reset-model'),
        { overwrite: true },
      )

      results.passkeyModel = await writeFile(
        path.join(baseDir, 'app', 'models', `Passkey.${ext}`),
        await read('passkey-model'),
        { overwrite: true },
      )

      results.twoFactorModel = await writeFile(
        path.join(baseDir, 'app', 'models', `TwoFactor.${ext}`),
        await read('two-factor-model'),
        { overwrite: true },
      )

      results.authEventModel = await writeFile(
        path.join(baseDir, 'app', 'models', `AuthEvent.${ext}`),
        await read('auth-event-model'),
        { overwrite: true },
      )

      results.validator = await writeFile(
        path.join(baseDir, 'app', 'validators', `AuthValidator.${ext}`),
        await read('auth-validator'),
        { overwrite: true },
      )

      results.controller = await writeFile(
        path.join(baseDir, 'app', 'controllers', `AuthController.${ext}`),
        await read('auth-controller'),
        { overwrite: true },
      )

      results.mailer = await writeFile(
        path.join(baseDir, 'app', 'mail', `mailer.${ext}`),
        await read('mailer'),
        { overwrite: true },
      )

      results.verifyEmailMail = await writeFile(
        path.join(baseDir, 'app', 'mail', `VerifyEmailMail.${ext}`),
        await read('verify-email-mail'),
        { overwrite: true },
      )

      results.resetPasswordMail = await writeFile(
        path.join(baseDir, 'app', 'mail', `ResetPasswordMail.${ext}`),
        await read('reset-password-mail'),
        { overwrite: true },
      )

      results.magicLinkMail = await writeFile(
        path.join(baseDir, 'app', 'mail', `MagicLinkMail.${ext}`),
        await read('magic-link-mail'),
        { overwrite: true },
      )

      results.securityNoticeMail = await writeFile(
        path.join(baseDir, 'app', 'mail', `SecurityNoticeMail.${ext}`),
        await read('security-notice-mail'),
        { overwrite: true },
      )
    }

    await fs.mkdir(path.join(baseDir, 'resources', 'mail'), { recursive: true })

    const writeView = async (name) =>
      writeFile(
        path.join(baseDir, 'resources', 'mail', `${name}.html`),
        await fs.readFile(path.join(TEMPLATES_DIR, `${name}-view.html`), 'utf-8'),
        { overwrite: true },
      )
    results.verifyEmailView = await writeView('verify-email')
    results.resetPasswordView = await writeView('reset-password')
    results.magicLinkView = await writeView('magic-link')
    results.securityNoticeView = await writeView('security-notice')

    // An existing migration is kept as it is: it may already have run
    // against a database, so rewriting it would be wrong too.
    const migrationsDir = path.join(baseDir, 'database', 'migrations')
    const writeMigration = async (name, offsetMs, template) => {
      const existing = await findExistingMigration(migrationsDir, name)
      if (existing) return existing
      return writeFile(
        path.join(migrationsDir, `${timestampSuffix(offsetMs)}_${name}.${ext}`),
        await read(template),
        { overwrite: true },
      )
    }

    results.userMigration = await writeMigration('create_users_table', 0, 'user-migration')

    results.sessionMigration = await writeMigration('create_auth_sessions_table', 1000, 'auth-session-migration')

    results.passwordResetMigration = await writeMigration('create_password_resets_table', 2000, 'password-reset-migration')

    results.oauthAccountMigration = await writeMigration('create_oauth_accounts_table', 3000, 'oauth-account-migration')

    results.passkeyMigration = await writeMigration('create_passkeys_table', 4000, 'passkey-migration')

    results.authEventMigration = await writeMigration('create_auth_events_table', 5000, 'auth-event-migration')

    results.twoFactorMigration = await writeMigration('create_auth_two_factor_table', 6000, 'two-factor-migration')

    return results
  }
}
