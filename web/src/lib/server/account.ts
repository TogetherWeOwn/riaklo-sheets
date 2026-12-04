import {
  Configuration, None, buildAuthorizationUrl, calculatePKCECodeChallenge,
  randomNonce, randomPKCECodeVerifier, randomState, authorizationCodeGrant,
  enableNonRepudiationChecks, fetchUserInfo, customFetch, ResponseBodyError, WWWAuthenticateChallengeError
} from 'openid-client';
import { base64url, EncryptJWT, jwtDecrypt } from 'jose';
import type { RequestEvent } from '@sveltejs/kit';
import { failRequest } from './platform';

const flowCookie = '__Host-sheet-signin';
const sessionCookie = '__Host-sheet-session';
const cookieOptions = { path: '/', httpOnly: true, secure: true, sameSite: 'lax' } as const;

function core(event: RequestEvent) {
  const issuer = event.platform?.env.CORE_ISSUER;
  const client = event.platform?.env.CORE_CLIENT_ID;
  const binding = event.platform?.env.CORE_AUTH;
  if (!binding || !issuer || !/^https:\/\/[a-z\d.-]+\.workers\.dev$/.test(issuer) || !client) {
    failRequest(event, 503, 'Sign-in is temporarily unavailable.');
  }
  // The core issuer exposes these endpoints in its OIDC discovery sheet.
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
  const secret = event.platform?.env.SHEETS_COOKIE_KEY;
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
  await seal(event, sessionCookie, { subject, token: tokens.access_token }, Math.min(tokens.expires_in, 3600));
}

export function signOut(event: RequestEvent) {
  event.cookies.delete(sessionCookie, cookieOptions);
}

export async function signedInSubject(event: RequestEvent) {
  const session = await unseal(event, sessionCookie);
  if (typeof session?.subject !== 'string' || typeof session.token !== 'string') return null;
  try {
    const member = await fetchUserInfo(core(event), session.token, session.subject);
    return member.sub;
  } catch (problem) {
    if ((problem instanceof ResponseBodyError || problem instanceof WWWAuthenticateChallengeError) && problem.status === 401) {
      signOut(event);
      return null;
    }
    failRequest(event, 503, 'Could not verify your account. Try again.');
  }
}
