/** Paths written. With rust: true only the views and migrations. */
export interface AuthGeneratorResults {
  userModel?: string
  sessionModel?: string
  passwordResetModel?: string
  validator?: string
  controller?: string
  mailer?: string
  verifyEmailMail?: string
  resetPasswordMail?: string
  verifyEmailView: string
  resetPasswordView: string
  magicLinkView: string
  securityNoticeView: string
  userMigration: string
  sessionMigration: string
  passwordResetMigration: string
  oauthAccountMigration: string
  passkeyMigration: string
  authEventMigration: string
  twoFactorMigration: string
  oauthAccountModel?: string
  passkeyModel?: string
  twoFactorModel?: string
  authEventModel?: string
  magicLinkMail?: string
  securityNoticeMail?: string
  userObserver?: string
  welcomeJob?: string
}

export declare class AuthGenerator {
  /** rust: an app with backend: 'rust' (the tylix crate has the auth code): writes only the migrations and mail views. */
  generate(baseDir: string, options?: { rust?: boolean }): Promise<AuthGeneratorResults>
}
