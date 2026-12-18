import { AuthService } from './auth.service';
import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { OAuth2Client } from 'google-auth-library';

jest.mock('jose', () => ({
  createRemoteJWKSet: jest.fn(),
  jwtVerify: jest.fn(),
}));

jest.mock('google-auth-library', () => ({ OAuth2Client: jest.fn() }));

function setup() {
  const verify = jest.fn();
  (OAuth2Client as unknown as jest.Mock).mockImplementation(() => ({
    verifyIdToken: verify,
  }));
  const prisma = {
    oAuthState: {
      findUnique: jest.fn(),
      deleteMany: jest.fn(),
      create: jest.fn(),
    },
    authIdentity: { findUnique: jest.fn(), create: jest.fn() },
    user: { findUnique: jest.fn() },
  };
  const users = { createOAuthUser: jest.fn(), getMe: jest.fn() };
  const jwt = { sign: jest.fn().mockReturnValue('ridewear-token') };
  const service = new AuthService(
    prisma as any,
    users as any,
    jwt as any,
    { get: jest.fn().mockReturnValue('google-client') } as any,
  );
  prisma.oAuthState.findUnique.mockResolvedValue({
    id: 'challenge',
    state: 'state',
    provider: 'google',
    purpose: 'login',
    codeVerifier: 'nonce',
    expiresAt: new Date(Date.now() + 60000),
  });
  prisma.oAuthState.deleteMany.mockResolvedValue({ count: 1 });
  const payload = {
    sub: 'google-subject',
    email: 'rider@gmail.com',
    email_verified: true,
    nonce: 'nonce',
    name: 'Rider',
  };
  verify.mockResolvedValue({ getPayload: () => payload });
  return { service, prisma, users, jwt, verify, payload };
}

describe('Google browser identity', () => {
  const dto = { state: 'state', idToken: 'signed-token' };
  test('checks Google signature/audience and signs RideWear token for linked subject', async () => {
    const s = setup();
    s.prisma.authIdentity.findUnique.mockResolvedValue({
      user: { id: 'rider', email: 'rider@gmail.com', displayName: 'Rider' },
    });
    expect(await s.service.googleLogin(dto)).toMatchObject({
      accessToken: 'ridewear-token',
    });
    expect(s.verify).toHaveBeenCalledWith({
      idToken: 'signed-token',
      audience: 'google-client',
    });
    expect(s.prisma.authIdentity.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          provider_providerSubjectId: {
            provider: 'google',
            providerSubjectId: 'google-subject',
          },
        },
      }),
    );
  });
  test('rejects wrong nonce without consuming challenge', async () => {
    const s = setup();
    s.payload.nonce = 'wrong';
    await expect(s.service.googleLogin(dto)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(s.prisma.oAuthState.deleteMany).not.toHaveBeenCalled();
  });
  test('rejects expired or missing state before contacting Google', async () => {
    const s = setup();
    s.prisma.oAuthState.findUnique.mockResolvedValue(null);
    await expect(s.service.googleLogin(dto)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(s.verify).not.toHaveBeenCalled();
  });
  test('rejects invalid signature and unverified email', async () => {
    const s = setup();
    s.verify.mockRejectedValueOnce(new Error('invalid'));
    await expect(s.service.googleLogin(dto)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    s.payload.email_verified = false;
    await expect(s.service.googleLogin(dto)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });
  test('atomic challenge consumption blocks concurrent replay', async () => {
    const s = setup();
    s.prisma.oAuthState.deleteMany.mockResolvedValue({ count: 0 });
    await expect(s.service.googleLogin(dto)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(s.jwt.sign).not.toHaveBeenCalled();
  });
  test('creates a new account directly from Google without prior registration', async () => {
    const s = setup();
    s.users.createOAuthUser.mockResolvedValue({ id: 'new', email: s.payload.email, displayName: 'Rider' });
    expect(await s.service.googleLogin(dto)).toMatchObject({ user: { id: 'new' } });
    expect(s.users.createOAuthUser).toHaveBeenCalledWith(expect.objectContaining({ provider: 'google' }));
  });
  test('links an existing Gmail account and preserves its user ID', async () => {
    const s = setup();
    s.prisma.user.findUnique.mockResolvedValue({ id: 'existing', email: s.payload.email, displayName: 'Rider' });
    expect(await s.service.googleLogin(dto)).toMatchObject({ user: { id: 'existing' } });
    expect(s.prisma.authIdentity.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ userId: 'existing', provider: 'google' }),
    }));
    expect(s.users.createOAuthUser).not.toHaveBeenCalled();
  });
  test('third-party email requests confirmation without consuming challenge', async () => {
    const s = setup();
    s.payload.email = 'rider@hotmail.com';
    s.prisma.user.findUnique.mockResolvedValue({ id: 'existing', passwordHash: 'hash' });
    expect(await s.service.googleLogin(dto)).toEqual({ requiresPasswordConfirmation: true });
    expect(s.prisma.oAuthState.deleteMany).not.toHaveBeenCalled();
    expect(s.jwt.sign).not.toHaveBeenCalled();
  });
  test('third-party email links after confirming the existing password', async () => {
    const s = setup();
    s.payload.email = 'rider@hotmail.com';
    s.prisma.user.findUnique.mockResolvedValue({ id: 'existing', email: s.payload.email,
      displayName: 'Rider', passwordHash: await bcrypt.hash('correct-password', 4) });
    expect(await s.service.googleLogin({ ...dto, existingPassword: 'correct-password' }))
      .toMatchObject({ user: { id: 'existing' } });
    expect(s.prisma.authIdentity.create).toHaveBeenCalled();
  });
  test('wrong confirmation password cannot link or issue a token', async () => {
    const s = setup();
    s.payload.email = 'rider@hotmail.com';
    s.prisma.user.findUnique.mockResolvedValue({ id: 'existing',
      passwordHash: await bcrypt.hash('correct-password', 4) });
    await expect(s.service.googleLogin({ ...dto, existingPassword: 'wrong' }))
      .rejects.toBeInstanceOf(UnauthorizedException);
    expect(s.prisma.authIdentity.create).not.toHaveBeenCalled();
    expect(s.jwt.sign).not.toHaveBeenCalled();
    expect(s.prisma.oAuthState.deleteMany).not.toHaveBeenCalled();
  });
  test('missing client ID leaves Google disabled', async () => {
    const s = setup();
    (s.service as any).config.get.mockReturnValue('');
    await expect(s.service.googleLogin(dto)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });
  test('link flow cannot be completed by a different logged-in user', async () => {
    const s = setup();
    s.prisma.oAuthState.findUnique.mockResolvedValue({
      id: 'challenge',
      provider: 'google',
      purpose: 'link',
      userId: 'owner',
      codeVerifier: 'nonce',
      expiresAt: new Date(Date.now() + 60000),
    });
    await expect(
      s.service.googleLogin(dto, 'link', 'other'),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(s.verify).not.toHaveBeenCalled();
  });
  test('a login challenge cannot be reused for account linking', async () => {
    const s = setup();
    await expect(
      s.service.googleLogin(dto, 'link', 'owner'),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(s.verify).not.toHaveBeenCalled();
  });
});
