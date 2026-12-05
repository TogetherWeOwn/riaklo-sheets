import {
  Configuration, None, buildAuthorizationUrl, calculatePKCECodeChallenge,
  randomNonce, randomPKCECodeVerifier, randomState, authorizationCodeGrant,
  enableNonRepudiationChecks, fetchUserInfo, customFetch
} from 'openid-client';
import { base64url, EncryptJWT, jwtDecrypt } from 'jose';
import type { RequestEvent } from '@sveltejs/kit';
import { admitMember } from './release-controls';
import { failRequest } from './platform';

const flowCookie = '__Host-sheet-signin';
const sessionCookie = '__Host-sheet-session';
const cookieOptions = { path: '/', httpOnly: true, secure: true, sameSite: 'lax' } as const;

function coreService(event: RequestEvent) {
  const issuer = event.locals.env.CORE_ISSUER;
  const client = event.locals.env.CORE_CLIENT_ID;
  const binding = event.locals.env.CORE_AUTH;
  if (!binding || !issuer || !/^https:\/\/[a-z\d.-]+\.workers\.dev$/.test(issuer) || !client) {
    failRequest(event, 503, 'Sign-in is temporarily unavailable.');
  }
  return { issuer, client, binding };
}

function core(event: RequestEvent) {
  const { issuer, client, binding } = coreService(event);
  const config = new Configuration({
    issuer,
    authorization_endpoint: issuer + '/authorize',
    token_endpoint: issuer + '/token',
    jwks_uri: issuer + '/jwks.json',
    userinfo_endpoint: issuer + '/userinfo',
    authorization_response_iss_parameter_supported: true
  }, client, { id_token_signed_response_alg: 'ES256' }, None());
  config[customFetch] = (url, { body, ...options }) => binding.fetch(url, {
    ...options,
    body: body instanceof Uint8Array ? new Uint8Array(body).buffer : body
  });
  enableNonRepudiationChecks(config);
  return config;
}

function cookieKey(event: RequestEvent) {
  const secret = event.locals.env.SHEETS_COOKIE_KEY;
  if (!secret || !/^[A-Za-z0-9_-]{43}$/.test(secret)) {
    failRequest(event, 503, 'Sign-in is temporarily unavailable.');
  }
  return base64url.decode(secret);
}

async function seal(event: RequestEvent, name: string, claims: Record<string, string>, age: number) {
  const value = await new EncryptJWT(claims)
    .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
    .setAudience(name)
    .setExpirationTime(Math.floor(Date.now() / 1000) + age)
    .encrypt(cookieKey(event));
  event.cookies.set(name, value, { ...cookieOptions, maxAge: age });
}

async function unseal(event: RequestEvent, name: string) {
  const value = event.cookies.get(name);
  if (!value) return null;
  const key = cookieKey(event);
  try {
    return (await jwtDecrypt(value, key, {
      audience: name, keyManagementAlgorithms: ['dir'], contentEncryptionAlgorithms: ['A256GCM']
    })).payload;
  } catch {
    return null;
  }
}

export async function beginSignIn(event: RequestEvent) {
  const config = core(event);
  const verifier = randomPKCECodeVerifier();
  const state = randomState();
  const nonce = randomNonce();
  const url = buildAuthorizationUrl(config, {
    redirect_uri: event.url.origin + '/auth/callback',
    scope: 'openid',
    state,
    nonce,
    code_challenge_method: 'S256',
    code_challenge: await calculatePKCECodeChallenge(verifier)
  });
  await seal(event, flowCookie, { verifier, state, nonce }, 600);
  return url.href;
}

export async function finishSignIn(event: RequestEvent) {
  const flow = await unseal(event, flowCookie);
  event.cookies.delete(flowCookie, cookieOptions);
  if (typeof flow?.verifier !== 'string' || typeof flow.state !== 'string' || typeof flow.nonce !== 'string') {
    throw new Error('Missing sign-in flow');
  }
  const config = core(event);
  const tokens = await authorizationCodeGrant(config, event.url, {
    pkceCodeVerifier: flow.verifier, expectedState: flow.state, expectedNonce: flow.nonce
  });
  const subject = tokens.claims()?.sub;
  if (!subject || !tokens.expires_in || tokens.expires_in < 1) throw new Error('Invalid core session');
  await fetchUserInfo(config, tokens.access_token, subject);
  const member = await loadMember(event, subject, tokens.access_token);
  if (!member) throw new Error('Invalid core session');
  if (!await admitMember(event, subject, member.canEdit)) return false;
  await seal(event, sessionCookie, { subject, token: tokens.access_token }, Math.min(tokens.expires_in, 3600));
  return true;
}

export function signOut(event: RequestEvent) {
  event.cookies.delete(sessionCookie, cookieOptions);
}

async function accountApi(event: RequestEvent, path: string, token: string) {
  const { issuer, binding } = coreService(event);
  let response: Response;
  try {
    response = await binding.fetch(issuer + path, {
      method: 'GET',
      redirect: 'manual',
      headers: { authorization: `Bearer ${token}`, 'x-request-id': event.locals.requestId }
    });
  } catch {
    failRequest(event, 503, 'Could not verify sheet access. Try again.');
  }
  if (response.status === 401) return undefined;
  if (!response.ok) failRequest(event, 503, 'Could not verify sheet access. Try again.');
  return await response.json().catch(() => {
    failRequest(event, 503, 'Could not verify sheet access. Try again.');
  }) as unknown;
}

function appList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(app => typeof app === 'string');
}

export async function draftScope(event: RequestEvent) {
  const cookie = event.cookies.get(sessionCookie);
  if (!cookie) return;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(cookie));
  return base64url.encode(new Uint8Array(digest));
}

export async function sheetMember(event: RequestEvent) {
  const session = await unseal(event, sessionCookie);
  if (typeof session?.subject !== 'string' || typeof session.token !== 'string') return null;
  const member = await loadMember(event, session.subject, session.token);
  if (member) event.locals.verifiedSession = true;
  return member;
}

async function loadMember(event: RequestEvent, subject: string, token: string) {
  const [accountResult, billingResult] = await Promise.allSettled([
    accountApi(event, '/api/v1/account-session', token),
    accountApi(event, '/billing/v1/entitlements', token)
  ]);
  if (accountResult.status === 'rejected') throw accountResult.reason;
  const account = accountResult.value as {
    sub?: unknown; account_id?: unknown; delete_after?: unknown;
  } | null | undefined;
  if (account === undefined) {
    signOut(event);
    return null;
  }
  const deadline = account?.delete_after;
  if (!account || account.sub !== subject ||
      typeof account.account_id !== 'string' || !account.account_id ||
      (deadline !== null && (typeof deadline !== 'number' || !Number.isSafeInteger(deadline) || deadline <= 0))) {
    failRequest(event, 503, 'Could not verify your account. Try again.');
  }

  if (billingResult.status === 'rejected') throw billingResult.reason;
  const entitlements = billingResult.value as {
    account_id?: unknown; apps?: unknown; export_apps?: unknown;
  } | null | undefined;
  if (entitlements === undefined) {
    signOut(event);
    return null;
  }
  if (!entitlements || entitlements.account_id !== account.account_id || !appList(entitlements.apps) ||
      !appList(entitlements.export_apps)) {
    failRequest(event, 503, 'Could not verify sheet access. Try again.');
  }

  const canRead = entitlements.apps.includes('sheets');
  return {
    subject,
    canRead,
    canEdit: canRead && deadline === null,
    canExport: entitlements.export_apps.includes('sheets')
  };
}
