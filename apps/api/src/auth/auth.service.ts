import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { OAuth2Client, type TokenPayload } from 'google-auth-library';
import { GoogleLoginDto } from './dto/google-login.dto';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import axios from 'axios';
import { createHash } from 'crypto';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { PrismaService } from '../prisma/prisma.service';
import { UsersService } from '../users/users.service';
import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { ChangePasswordDto } from './dto/change-password.dto';
import { OAuthDto } from './dto/oauth.dto';
import { OAuthCallbackDto } from './dto/oauth-callback.dto';
import { pkceChallenge, randomUrlSafe } from '../domain/oauth-utils';
import { deleteExpiredAuthSecrets } from '../security/ephemeral-secret-cleanup';

type IdentityProvider = 'facebook' | 'microsoft';

const PASSWORD_RESET_TTL_MS = 60 * 60 * 1000;
const FORGOT_PASSWORD_MESSAGE =
  'If an account exists for this email, a password reset link has been sent.';
/** Compared when the account has no local password so missing users are not faster. */
const DUMMY_PASSWORD_HASH = bcrypt.hashSync('ridewear-login-timing-dummy', 10);

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly users: UsersService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
  ) {}

  async register(dto: RegisterDto) {
    const email = dto.email.toLowerCase().trim();
    const existing = await this.prisma.user.findUnique({
      where: { email },
    });
    if (existing) {
      throw new ConflictException({
        code: 'EMAIL_ALREADY_REGISTERED',
        message: 'An account with this email already exists.',
      });
    }
    const passwordHash = await bcrypt.hash(dto.password, 10);
    try {
      const user = await this.users.createLocalUser({
        email,
        displayName: dto.displayName.trim(),
        passwordHash,
      });
      return this.tokenResponse(user.id, user.email, user.displayName);
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw new ConflictException({
          code: 'EMAIL_ALREADY_REGISTERED',
          message: 'An account with this email already exists.',
        });
      }
      throw err;
    }
  }

  async login(dto: LoginDto) {
    const email = dto.email.toLowerCase().trim();
    const user = await this.prisma.user.findUnique({
      where: { email },
    });
    const ok = await bcrypt.compare(
      dto.password,
      user?.passwordHash ?? DUMMY_PASSWORD_HASH,
    );
    if (!user?.passwordHash || !ok) {
      throw new UnauthorizedException({
        code: 'INVALID_CREDENTIALS',
        message: 'Invalid email or password.',
      });
    }
    return this.tokenResponse(user.id, user.email, user.displayName);
  }

  /**
   * Always returns the same generic success payload (anti-enumeration).
   * In non-production when SMTP is not configured, includes `devResetToken`
   * only when a reset was actually issued — never in production.
   */
  async forgotPassword(dto: ForgotPasswordDto) {
    await deleteExpiredAuthSecrets(this.prisma);
    const email = dto.email.toLowerCase().trim();
    const generic = {
      ok: true as const,
      message: FORGOT_PASSWORD_MESSAGE,
    };

    const user = await this.prisma.user.findUnique({ where: { email } });
    // OAuth-only accounts (no password) get the same generic response.
    if (!user?.passwordHash) {
      this.logger.log('Password reset requested');
      return generic;
    }

    const rawToken = randomUrlSafe(32);
    const tokenHash = this.hashResetToken(rawToken);
    const expiresAt = new Date(Date.now() + PASSWORD_RESET_TTL_MS);

    await this.prisma.passwordResetToken.deleteMany({
      where: { userId: user.id, usedAt: null },
    });
    await this.prisma.passwordResetToken.create({
      data: {
        userId: user.id,
        tokenHash,
        expiresAt,
      },
    });

    let mailed = false;
    try {
      mailed = await this.trySendPasswordResetEmail(email, rawToken);
    } catch {
      // Do not reveal delivery failures or account existence to the client.
      this.logger.warn('Password reset email delivery failed');
      mailed = false;
    }
    this.logger.log(
      mailed
        ? 'Password reset email dispatched'
        : 'Password reset requested (email delivery not configured)',
    );

    if (!mailed && this.allowDevResetToken()) {
      return { ...generic, devResetToken: rawToken };
    }
    return generic;
  }

  async resetPassword(dto: ResetPasswordDto) {
    const tokenHash = this.hashResetToken(dto.token.trim());
    const row = await this.prisma.passwordResetToken.findUnique({
      where: { tokenHash },
      include: { user: true },
    });
    if (!row || row.usedAt || row.expiresAt < new Date()) {
      throw new BadRequestException({
        code: 'INVALID_RESET_TOKEN',
        message: 'This password reset link is invalid or has expired.',
      });
    }

    const passwordHash = await bcrypt.hash(dto.password, 10);
    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id: row.userId },
        data: { passwordHash },
      }),
      this.prisma.passwordResetToken.update({
        where: { id: row.id },
        data: { usedAt: new Date() },
      }),
      // Invalidate any other outstanding tokens for this user.
      this.prisma.passwordResetToken.updateMany({
        where: { userId: row.userId, usedAt: null, id: { not: row.id } },
        data: { usedAt: new Date() },
      }),
    ]);

    return { ok: true as const, message: 'Password has been reset.' };
  }

  /** Authenticated password change. Does not use reset tokens. */
  async changePassword(userId: string, dto: ChangePasswordDto) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user?.passwordHash) {
      throw new BadRequestException({
        code: 'NO_LOCAL_PASSWORD',
        message: 'This account does not use a password.',
      });
    }
    const matches = await bcrypt.compare(
      dto.currentPassword,
      user.passwordHash,
    );
    if (!matches) {
      throw new UnauthorizedException({
        code: 'INVALID_CURRENT_PASSWORD',
        message: 'Current password is incorrect.',
      });
    }
    const passwordHash = await bcrypt.hash(dto.newPassword, 10);
    await this.prisma.user.update({
      where: { id: userId },
      data: { passwordHash },
    });
    return { ok: true as const, message: 'Password has been changed.' };
  }

  private hashResetToken(rawToken: string) {
    return createHash('sha256').update(rawToken).digest('hex');
  }

  private allowDevResetToken() {
    return this.config.get('NODE_ENV') !== 'production';
  }

  /** Returns true when a reset email was handed to the SMTP transport. */
  private async trySendPasswordResetEmail(
    email: string,
    rawToken: string,
  ): Promise<boolean> {
    const smtpHost = this.config.get<string>('SMTP_HOST');
    const mailFrom = this.config.get<string>('MAIL_FROM');
    if (!smtpHost || !mailFrom) {
      return false;
    }

    const nodemailer = await import('nodemailer');
    const port = Number(this.config.get('SMTP_PORT', '587'));
    const secure = this.config.get('SMTP_SECURE') === 'true' || port === 465;
    const transporter = nodemailer.createTransport({
      host: smtpHost,
      port,
      secure,
      auth: this.config.get<string>('SMTP_USER')
        ? {
            user: this.config.get<string>('SMTP_USER'),
            pass: this.config.get<string>('SMTP_PASS'),
          }
        : undefined,
    });

    const publicBase = this.config.get(
      'PASSWORD_RESET_PUBLIC_URL',
      'ridewear://reset-password',
    );
    const resetUrl = `${publicBase}?token=${encodeURIComponent(rawToken)}`;

    await transporter.sendMail({
      from: mailFrom,
      to: email,
      subject: 'Reset your RideWear password',
      text: [
        'We received a request to reset your RideWear password.',
        '',
        `Open this link to choose a new password (expires in 1 hour):`,
        resetUrl,
        '',
        'If you did not request this, you can ignore this email.',
      ].join('\n'),
    });
    return true;
  }

  private googleClientId(): string {
    return (this.config.get<string>('GOOGLE_CLIENT_ID') ?? '').trim();
  }

  async startGoogleLogin(purpose: 'login' | 'link' = 'login', userId?: string) {
    if (purpose === 'link' && !userId)
      throw new UnauthorizedException('Link requires authentication');
    const clientId = this.googleClientId();
    if (!clientId)
      throw new BadRequestException('Google login is not configured');
    await deleteExpiredAuthSecrets(this.prisma);
    const state = randomUrlSafe(32);
    const nonce = randomUrlSafe(32);
    await this.prisma.oAuthState.create({
      data: {
        state,
        provider: 'google',
        purpose,
        userId: userId ?? null,
        codeVerifier: nonce,
        expiresAt: new Date(Date.now() + 10 * 60 * 1000),
      },
    });
    return { clientId, state, nonce };
  }

  async googleLogin(
    dto: GoogleLoginDto,
    purpose: 'login' | 'link' = 'login',
    userId?: string,
  ) {
    const clientId = this.googleClientId();
    if (!clientId)
      throw new BadRequestException('Google login is not configured');
    const row = await this.prisma.oAuthState.findUnique({
      where: { state: dto.state },
    });
    if (
      !row ||
      row.provider !== 'google' ||
      row.purpose !== purpose ||
      (purpose === 'link' && (!userId || row.userId !== userId)) ||
      row.expiresAt <= new Date()
    ) {
      throw new UnauthorizedException('Invalid or expired Google sign-in');
    }
    let payload: TokenPayload | undefined;
    try {
      const ticket = await new OAuth2Client(clientId).verifyIdToken({
        idToken: dto.idToken,
        audience: clientId,
      });
      payload = ticket.getPayload();
    } catch {
      throw new UnauthorizedException('Invalid Google credential');
    }
    if (
      !payload?.sub ||
      !payload.email ||
      payload.email_verified !== true ||
      (payload as { nonce?: string }).nonce !== row.codeVerifier
    ) {
      throw new UnauthorizedException('Invalid Google identity or nonce');
    }
    // Only Google-hosted addresses prove current ownership of an existing email.
    // Third-party addresses need the existing password once, within this flow.
    const authoritativeEmail =
      payload.email.toLowerCase().endsWith('@gmail.com') || Boolean(payload.hd);
    let allowEmailLink = authoritativeEmail;
    if (purpose === 'login' && !authoritativeEmail) {
      const linked = await this.prisma.authIdentity.findUnique({
        where: { provider_providerSubjectId: {
          provider: 'google', providerSubjectId: payload.sub,
        } },
      });
      if (!linked) {
        const owner = await this.prisma.user.findUnique({
          where: { email: payload.email.toLowerCase() },
        });
        if (owner) {
          if (!owner.passwordHash) {
            throw new ConflictException({
              code: 'EMAIL_IN_USE_LINK_REQUIRED',
              message: 'Sign in with the existing provider and link Google in Profile.',
            });
          }
          if (dto.existingPassword === undefined) return { requiresPasswordConfirmation: true };
          if (!(await bcrypt.compare(dto.existingPassword, owner.passwordHash))) {
            throw new UnauthorizedException({
              code: 'INVALID_CREDENTIALS', message: 'Invalid password.',
            });
          }
          allowEmailLink = true;
        }
      }
    }
    // Single-use even if the same callback is submitted concurrently.
    const consumed = await this.prisma.oAuthState.deleteMany({
      where: {
        id: row.id,
        state: dto.state,
        provider: 'google',
        purpose,
        expiresAt: { gt: new Date() },
      },
    });
    if (consumed.count !== 1)
      throw new UnauthorizedException('Google sign-in already used');
    try {
      const identity = {
        provider: 'google',
        providerSubjectId: payload.sub,
        email: payload.email.toLowerCase(),
        displayName: payload.name || payload.email.split('@')[0],
        avatarUrl: payload.picture ?? null,
      };
      return purpose === 'link'
        ? await this.linkIdentity(userId!, identity)
        : await this.loginWithIdentity(identity, allowEmailLink);
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw new ConflictException(
          'Account already exists; sign in with your existing method',
        );
      }
      throw err;
    }
  }

  /** Public provider capability map for Flutter login UI. */
  providersStatus() {
    return {
      email: { enabled: true },
      google: { enabled: Boolean(this.googleClientId()) },
      facebook: {
        enabled: this.isFacebookConfigured(),
        configured: this.isFacebookConfigured(),
      },
      microsoft: {
        enabled: this.isMicrosoftConfigured(),
        configured: this.isMicrosoftConfigured(),
      },
      demoOAuthAllowed: this.allowDemoOAuth(),
      oauthRedirectUri: this.config.get(
        'OAUTH_REDIRECT_URI',
        'ridewear://oauth/callback',
      ),
    };
  }

  /**
   * Start PKCE authorization for login or link.
   * Returns URL for the mobile browser / ASWebAuthenticationSession.
   */
  async startOAuth(
    provider: IdentityProvider,
    purpose: 'login' | 'link',
    userId?: string,
  ) {
    if (purpose === 'link' && !userId) {
      throw new UnauthorizedException('Link requires authentication');
    }
    if (provider === 'facebook' && !this.isFacebookConfigured()) {
      throw new BadRequestException(
        'Facebook login is not configured on this server',
      );
    }
    if (provider === 'microsoft' && !this.isMicrosoftConfigured()) {
      throw new BadRequestException(
        'Microsoft login is not configured on this server',
      );
    }

    const state = randomUrlSafe(24);
    const codeVerifier = randomUrlSafe(32);
    const redirectUri = this.config.get(
      'OAUTH_REDIRECT_URI',
      'ridewear://oauth/callback',
    );
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
    await deleteExpiredAuthSecrets(this.prisma);
    await this.prisma.oAuthState.create({
      data: {
        state,
        provider,
        purpose,
        codeVerifier,
        userId: userId ?? null,
        redirectUri,
        expiresAt,
      },
    });

    const challenge = pkceChallenge(codeVerifier);
    const url =
      provider === 'facebook'
        ? this.facebookAuthUrl(state, challenge, redirectUri)
        : this.microsoftAuthUrl(state, challenge, redirectUri);

    return { authorizationUrl: url, state, redirectUri };
  }

  async finishOAuth(
    dto: OAuthCallbackDto,
    mode: 'login' | 'link',
    userId?: string,
  ) {
    const row = await this.prisma.oAuthState.findUnique({
      where: { state: dto.state },
    });
    if (!row || row.expiresAt < new Date()) {
      throw new UnauthorizedException('Invalid or expired OAuth state');
    }
    if (row.purpose !== mode) {
      throw new BadRequestException('OAuth state purpose mismatch');
    }
    if (mode === 'link' && row.userId !== userId) {
      throw new UnauthorizedException('OAuth state does not match user');
    }

    await this.prisma.oAuthState.delete({ where: { id: row.id } });

    const provider = row.provider as IdentityProvider;
    const identity = await this.exchangeCode(provider, {
      code: dto.code,
      codeVerifier: row.codeVerifier ?? dto.codeVerifier,
      redirectUri: row.redirectUri ?? dto.redirectUri,
    });

    if (mode === 'link') {
      return this.linkIdentity(userId!, identity);
    }
    return this.loginWithIdentity(identity);
  }

  /**
   * Legacy/demo token path for non-production when providers are unset.
   * Does NOT merge accounts by email.
   */
  async oauthLegacy(dto: OAuthDto) {
    const identity = await this.resolveLegacyIdentity(dto);
    return this.loginWithIdentity(identity);
  }

  private async loginWithIdentity(identity: {
    provider: string;
    providerSubjectId: string;
    email?: string | null;
    displayName: string;
    avatarUrl?: string | null;
  }, allowEmailLink = false) {
    const linked = await this.prisma.authIdentity.findUnique({
      where: {
        provider_providerSubjectId: {
          provider: identity.provider,
          providerSubjectId: identity.providerSubjectId,
        },
      },
      include: { user: true },
    });
    if (linked) {
      return this.tokenResponse(
        linked.user.id,
        linked.user.email,
        linked.user.displayName,
      );
    }

    // Google may link only after current email ownership or password verification.
    if (identity.email) {
      const emailOwner = await this.prisma.user.findUnique({
        where: { email: identity.email.toLowerCase() },
      });
      if (emailOwner) {
        if (allowEmailLink && identity.provider === 'google') {
          await this.linkIdentity(emailOwner.id, identity);
          return this.tokenResponse(emailOwner.id, emailOwner.email, emailOwner.displayName);
        }
        throw new ConflictException({
          code: 'EMAIL_IN_USE_LINK_REQUIRED',
          message:
            'An account with this email already exists. Sign in with email, then link this login method in Profile.',
        });
      }
    }

    const user = await this.users.createOAuthUser({
      email: identity.email?.toLowerCase() ?? null,
      displayName: identity.displayName,
      provider: identity.provider,
      providerSubjectId: identity.providerSubjectId,
      avatarUrl: identity.avatarUrl,
    });
    return this.tokenResponse(user.id, user.email, user.displayName);
  }

  private async linkIdentity(
    userId: string,
    identity: {
      provider: string;
      providerSubjectId: string;
      email?: string | null;
      displayName: string;
      avatarUrl?: string | null;
    },
  ) {
    const existing = await this.prisma.authIdentity.findUnique({
      where: {
        provider_providerSubjectId: {
          provider: identity.provider,
          providerSubjectId: identity.providerSubjectId,
        },
      },
    });
    if (existing && existing.userId !== userId) {
      throw new ConflictException(
        'This login method is already linked to another RideWear account',
      );
    }
    if (existing) {
      return this.users.getMe(userId);
    }
    await this.prisma.authIdentity.create({
      data: {
        userId,
        provider: identity.provider,
        providerSubjectId: identity.providerSubjectId,
        providerEmail: identity.email?.toLowerCase() ?? null,
        avatarUrl: identity.avatarUrl ?? null,
      },
    });
    return this.users.getMe(userId);
  }

  private async exchangeCode(
    provider: IdentityProvider,
    input: {
      code: string;
      codeVerifier?: string | null;
      redirectUri?: string | null;
    },
  ) {
    if (provider === 'facebook') {
      return this.exchangeFacebook(input);
    }
    return this.exchangeMicrosoft(input);
  }

  private async exchangeFacebook(input: {
    code: string;
    codeVerifier?: string | null;
    redirectUri?: string | null;
  }) {
    const appId = this.config.get<string>('FACEBOOK_APP_ID');
    const secret = this.config.get<string>('FACEBOOK_APP_SECRET');
    const redirectUri =
      input.redirectUri ||
      this.config.get('OAUTH_REDIRECT_URI', 'ridewear://oauth/callback');
    const tokenUrl = 'https://graph.facebook.com/v19.0/oauth/access_token';
    const { data: token } = await axios.get(tokenUrl, {
      params: {
        client_id: appId,
        client_secret: secret,
        redirect_uri: redirectUri,
        code: input.code,
        code_verifier: input.codeVerifier || undefined,
      },
    });
    const { data: me } = await axios.get('https://graph.facebook.com/me', {
      params: {
        fields: 'id,name,email,picture.type(large)',
        access_token: token.access_token,
      },
    });
    return {
      provider: 'facebook',
      providerSubjectId: String(me.id),
      email: me.email ?? null,
      displayName: me.name ?? 'Facebook rider',
      avatarUrl: me.picture?.data?.url ?? null,
    };
  }

  private async exchangeMicrosoft(input: {
    code: string;
    codeVerifier?: string | null;
    redirectUri?: string | null;
  }) {
    const clientId = this.config.get<string>('MICROSOFT_CLIENT_ID')!;
    const tenant = this.config.get('MICROSOFT_TENANT_ID', 'common');
    const redirectUri =
      input.redirectUri ||
      this.config.get('OAUTH_REDIRECT_URI', 'ridewear://oauth/callback') ||
      'ridewear://oauth/callback';
    const body = new URLSearchParams({
      client_id: clientId,
      grant_type: 'authorization_code',
      code: input.code,
      redirect_uri: redirectUri,
      code_verifier: input.codeVerifier || '',
      scope: 'openid profile email offline_access',
    });
    // Public client + PKCE: no client_secret required for native apps.
    const secret = this.config.get<string>('MICROSOFT_CLIENT_SECRET');
    if (secret) body.set('client_secret', secret);

    const { data: token } = await axios.post(
      `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`,
      body.toString(),
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } },
    );

    const jwks = createRemoteJWKSet(
      new URL(
        `https://login.microsoftonline.com/${tenant}/discovery/v2.0/keys`,
      ),
    );
    const { payload } = await jwtVerify(token.id_token, jwks, {
      audience: clientId,
    });
    return {
      provider: 'microsoft',
      providerSubjectId: String(payload.oid ?? payload.sub),
      email:
        (payload.preferred_username as string) ??
        (payload.email as string) ??
        null,
      displayName:
        (payload.name as string) ??
        (payload.preferred_username as string) ??
        'Microsoft rider',
      avatarUrl: null as string | null,
    };
  }

  private facebookAuthUrl(
    state: string,
    challenge: string,
    redirectUri: string,
  ) {
    const appId = this.config.get<string>('FACEBOOK_APP_ID');
    const params = new URLSearchParams({
      client_id: appId!,
      redirect_uri: redirectUri,
      state,
      response_type: 'code',
      scope: 'public_profile,email',
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });
    return `https://www.facebook.com/v19.0/dialog/oauth?${params}`;
  }

  private microsoftAuthUrl(
    state: string,
    challenge: string,
    redirectUri: string,
  ) {
    const clientId = this.config.get<string>('MICROSOFT_CLIENT_ID');
    const tenant = this.config.get('MICROSOFT_TENANT_ID', 'common');
    const params = new URLSearchParams({
      client_id: clientId!,
      response_type: 'code',
      redirect_uri: redirectUri,
      response_mode: 'query',
      scope: 'openid profile email offline_access',
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });
    return `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize?${params}`;
  }

  private async resolveLegacyIdentity(dto: OAuthDto) {
    const allowDemo = this.allowDemoOAuth();
    if (dto.provider === 'facebook') {
      return this.verifyFacebookLegacy(dto.accessToken, allowDemo);
    }
    if (dto.provider === 'microsoft') {
      return this.verifyMicrosoftLegacy(dto.accessToken, allowDemo);
    }
    throw new UnauthorizedException('Unsupported provider');
  }

  private async verifyFacebookLegacy(accessToken: string, allowDemo: boolean) {
    if (!this.isFacebookConfigured()) {
      if (!allowDemo || !accessToken.startsWith('demo:')) {
        throw new UnauthorizedException(
          'Facebook OAuth not configured (use demo:userId in non-production)',
        );
      }
      const id = accessToken.slice('demo:'.length) || 'fb-demo';
      return {
        provider: 'facebook',
        providerSubjectId: id,
        email: null as string | null,
        displayName: `Facebook ${id}`,
        avatarUrl: null as string | null,
      };
    }
    const { data } = await axios.get('https://graph.facebook.com/me', {
      params: {
        fields: 'id,name,email,picture.type(large)',
        access_token: accessToken,
      },
    });
    return {
      provider: 'facebook',
      providerSubjectId: String(data.id),
      email: data.email ?? null,
      displayName: data.name ?? 'Facebook rider',
      avatarUrl: data.picture?.data?.url ?? null,
    };
  }

  private async verifyMicrosoftLegacy(accessToken: string, allowDemo: boolean) {
    if (!this.isMicrosoftConfigured()) {
      if (!allowDemo || !accessToken.startsWith('demo:')) {
        throw new UnauthorizedException(
          'Microsoft OAuth not configured (use demo:userId in non-production)',
        );
      }
      const id = accessToken.slice('demo:'.length) || 'ms-demo';
      return {
        provider: 'microsoft',
        providerSubjectId: id,
        email: null as string | null,
        displayName: `Microsoft ${id}`,
        avatarUrl: null as string | null,
      };
    }
    const tenant = this.config.get('MICROSOFT_TENANT_ID', 'common');
    const clientId = this.config.get<string>('MICROSOFT_CLIENT_ID')!;
    const jwks = createRemoteJWKSet(
      new URL(
        `https://login.microsoftonline.com/${tenant}/discovery/v2.0/keys`,
      ),
    );
    const { payload } = await jwtVerify(accessToken, jwks, {
      audience: clientId,
    });
    return {
      provider: 'microsoft',
      providerSubjectId: String(payload.oid ?? payload.sub),
      email:
        (payload.preferred_username as string) ??
        (payload.email as string) ??
        null,
      displayName:
        (payload.name as string) ??
        (payload.preferred_username as string) ??
        'Microsoft rider',
      avatarUrl: null as string | null,
    };
  }

  private isFacebookConfigured() {
    return Boolean(
      this.config.get('FACEBOOK_APP_ID') &&
      this.config.get('FACEBOOK_APP_SECRET'),
    );
  }

  private isMicrosoftConfigured() {
    return Boolean(this.config.get('MICROSOFT_CLIENT_ID'));
  }

  private allowDemoOAuth() {
    // ALLOW_DEMO_OAUTH must not turn demo: tokens into a production login.
    return this.config.get('NODE_ENV') !== 'production';
  }

  private tokenResponse(
    userId: string,
    email: string | null | undefined,
    displayName: string,
  ) {
    // The device stores this token. Email stays on the login response body,
    // which the client keeps in memory, and is loaded later from /users/me.
    const accessToken = this.jwt.sign({ sub: userId });
    return {
      accessToken,
      user: { id: userId, email: email ?? null, displayName },
    };
  }
}
