import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@ultrst-armada/kloks/auth', () => ({
  DEFAULT_LUTH_URL: 'https://luth.example.test',
}));

import { authenticateLuthRequest, getLuthSession } from '../scaffolds/vite/src/backend/auth/luthSession';
import { handleSkipoApplicationOAuth } from '../scaffolds/vite/src/backend/auth/applicationOAuthBff';

const origin = 'https://app.example.test';
const env = { APP_URL: origin };
const envelope = 's1.'+'a'.repeat(16)+'.'+'b'.repeat(64);
const cookie = '__Host-ultrst_oidc_session='+envelope;
const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe('Skipo Vite canonical Luth boundary', () => {
  it('rejects requests without a first-party session or verified bearer', async () => {
    const sender = vi.fn();
    globalThis.fetch = sender as typeof fetch;
    const result = await authenticateLuthRequest(new Request(origin+'/api/workspaces'),env);
    expect(result.status).toBe(401);
    expect(sender).not.toHaveBeenCalled();
  });

  it('uses actual Luth opaque session identity and scrubs forged request authority', async () => {
    const sender = vi.fn(async (input:RequestInfo|URL, options?:RequestInit) => {
      expect(String(input)).toContain('/api/app-session/v1/inspect');
      expect(JSON.parse(String(options?.body))).toMatchObject({ envelope });
      return Response.json({ authenticated:true,
        user: { id:'verified-user', email:'verified@example.test',
          name:'Verified', roles:['admin'] },
        session: { id:'live-luth-session', expiresAt:new Date(Date.now()+3600_000).toISOString() } });
    });
    globalThis.fetch = sender as typeof fetch;
    const request = new Request(origin+'/api/workspaces', {
      headers: { cookie:'__Host-skipo_guest=opaque; '+cookie, 'x-user-id':'attacker-user',
        'x-user-role':'admin', 'x-app-id':'srkl', authorization:'Bearer attacker' },
    });
    const session=await getLuthSession(request,env);
    expect(session?.session.id).toBe('live-luth-session');
    expect(session?.user).not.toHaveProperty('roles');
    const result=await authenticateLuthRequest(request,env);
    expect(result.status).toBeUndefined();
    const headers=new Headers(result.request?.headers);
    expect(headers.get('x-user-id')).toBe('verified-user');
    expect(headers.get('x-user-email')).toBe('verified@example.test');
    expect(headers.get('x-user-role')).toBe('user');
    expect(headers.get('x-app-id')).toBeNull();
    expect(headers.get('authorization')).toBeNull();
    expect(sender).toHaveBeenCalledTimes(2);
  });

  it('UserInfo bearer does not impersonate an audience/workspace-specific capability session', async () => {
    const sender=vi.fn(async()=>Response.json({
      sub:'verified-user',email:'verified@example.test',roles:['admin'] }));
    globalThis.fetch=sender as typeof fetch;
    const request=new Request(origin+'/api/workspaces',{
      headers:{authorization:'Bearer a-valid-userinfo-token', 'x-user-role':'admin'} });
    expect(await getLuthSession(request,env)).toBeNull();
    const result=await authenticateLuthRequest(request,env);
    expect(result.status).toBeUndefined();
    expect(result.request?.headers.get('x-user-role')).toBe('user');
    expect(result.request?.headers.get('authorization')).toBeNull();
    expect(sender).toHaveBeenCalledTimes(1);
  });

  it('ignores env.APP_URL for auth while rejecting untrusted request origins',async()=>{
    globalThis.fetch=vi.fn(async(input:RequestInfo|URL)=>{
      const u=String(input);
      if(u.includes('/openid-configuration')) return Response.json({issuer:'https://luth.blueprint-ninjastudios.workers.dev/api/auth'});
      return Response.json({authenticated:true,user:{id:'verified-user',email:'verified@example.test'},session:{id:'live-luth-session',expiresAt:new Date(Date.now()+3600_000).toISOString()}});
    }) as typeof fetch;
    const request=new Request(origin+'/api/auth/oidc/discovery');
    const noBinding=await handleSkipoApplicationOAuth(request,{});
    expect(noBinding?.status).toBe(200);
    const foreign=await handleSkipoApplicationOAuth(request,{APP_URL:'https://other.example.test'});
    expect(foreign?.status).toBe(200);
    expect((await getLuthSession(new Request(origin+'/api/workspaces',{headers:{cookie}}),{APP_URL:'https://other.example.test'}))?.session.id).toBe('live-luth-session');
    const insecure=await handleSkipoApplicationOAuth(new Request('http://evil.example/api/auth/oidc/discovery'),{});
    expect(insecure?.status).toBe(503);
  });

  it('does not authenticate static assets or public health requests', async () => {
    const sender=vi.fn();
    globalThis.fetch=sender as typeof fetch;
    const asset=await authenticateLuthRequest(new Request(origin+'/assets/app.js'),env);
    const health=await authenticateLuthRequest(new Request(origin+'/api/health'),env);
    expect(asset.request).toBeDefined();
    expect(health.request).toBeDefined();
    expect(sender).not.toHaveBeenCalled();
  });

  it('keeps OIDC under the official Kloks BFF and forbids admin login',async()=>{
    const source=await handleSkipoApplicationOAuth(
      new Request(origin+'/api/auth/oidc/discovery'),env);
    expect(source).not.toBeNull();
    expect(source!.status).toBeLessThan(500);
    const sender=vi.fn();
    globalThis.fetch=sender as typeof fetch;
    const legacy=await handleSkipoApplicationOAuth(
      new Request(origin+'/api/auth/admin/login',{method:'POST'}),env);
    expect(legacy).toBeNull();
    expect(sender).not.toHaveBeenCalled();
  },15000);

  it('revoked or expired Luth sessions fail closed',async()=>{
    globalThis.fetch=vi.fn(async()=>Response.json({error:'revoked'},{status:401})) as typeof fetch;
    const request=new Request(origin+'/api/capabilities',{headers:{cookie}});
    expect(await getLuthSession(request,env)).toBeNull();
    expect((await authenticateLuthRequest(request,env)).status).toBe(401);
  });
});
