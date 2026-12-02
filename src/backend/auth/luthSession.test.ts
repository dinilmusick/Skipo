import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  authenticateLuthRequest, getLuthSession,
  handleRootApplicationOAuth, proxyLuthAuthRequest,
} from './luthSession.js';

const origin='https://app.example';
const env={APP_URL:origin,SYSTEM_DATABASE_URL_1:'postgresql://not-for-auth.invalid/db'};
const envelope='s1.'+'a'.repeat(16)+'.'+'b'.repeat(64);
const cookie='__Host-ultrst_oidc_session='+envelope;
const originalFetch=globalThis.fetch;

afterEach(()=>{
  globalThis.fetch=originalFetch;
  vi.restoreAllMocks();
});

describe('Skipo framework-root official Luth and guest boundary',()=>{
  it('rejects guest-only and generic bearer credentials before any protected call',async()=>{
    const sender=vi.fn();globalThis.fetch=sender as typeof fetch;
    const guest=new Request(origin+'/api/private',{
      headers:{cookie:'__Host-skipo_guest=opaque','x-skipo-guest-lease':'attacker'},
    });
    await expect(authenticateLuthRequest(guest,env))
      .resolves.toMatchObject({status:401});
    const bearer=new Request(origin+'/api/private',{
      headers:{authorization:'Bearer a-random-token'},
    });
    await expect(authenticateLuthRequest(bearer,env))
      .resolves.toMatchObject({status:401});
    expect(sender).not.toHaveBeenCalled();
  });

  it('accepts a genuine opaque session, never forwards guest credentials to Luth',async()=>{
    const sender=vi.fn(async(input:RequestInfo|URL,init?:RequestInit)=>{
      expect(String(input)).toContain('/api/app-session/v1/inspect');
      expect(String(input)).not.toContain('/api/session');
      const body=JSON.parse(String(init?.body));
      expect(body).toMatchObject({envelope});
      expect(JSON.stringify(body)).not.toContain('skipo_guest');
      return Response.json({
        authenticated:true,user:{id:'verified-user',
          email:'verified@example.test',name:'Verified',roles:['admin']},
        session:{id:'real-session-7',
          expiresAt:new Date(Date.now()+3600_000).toISOString()},
      });
    });
    globalThis.fetch=sender as typeof fetch;
    const req=new Request(origin+'/api/private',{
      headers:{cookie:'__Host-skipo_guest=opaque; '+cookie,
        'x-user-id':'attacker','x-session-id':'attacker',
        'x-user-role':'admin','x-skipo-guest-lease':'opaque',
        authorization:'Bearer attacker'},
    });
    const session=await getLuthSession(req,env);
    expect(session?.session.id).toBe('real-session-7');
    expect(session?.user).not.toHaveProperty('roles');
    const result=await authenticateLuthRequest(req,env);
    expect(result.status).toBeUndefined();
    const headers=new Headers(result.request?.headers);
    expect(headers.get('x-user-id')).toBe('verified-user');
    expect(headers.get('x-user-email')).toBe('verified@example.test');
    expect(headers.get('x-user-role')).toBe('user');
    expect(headers.get('x-session-id')).toBe('real-session-7');
    expect(headers.get('authorization')).toBeNull();
    expect(headers.get('x-skipo-guest-lease')).toBeNull();
    expect(sender).toHaveBeenCalledTimes(2);
  });

  it('never accepts legacy host cookies as an application session',async()=>{
    const sender=vi.fn(); globalThis.fetch=sender as typeof fetch;
    const request=new Request(origin+'/api/private',{
      headers:{cookie:'luth-session=legacy-token; session=generic-token'},
    });
    expect(await getLuthSession(request,env)).toBeNull();
    expect((await authenticateLuthRequest(request,env)).status).toBe(401);
    expect(sender).not.toHaveBeenCalled();
  });

  it('retired proxies cannot mint cookies or return browser bearer tokens',async()=>{
    const sender=vi.fn();globalThis.fetch=sender as typeof fetch;
    for(const path of ['/api/auth/login','/api/auth/admin/login','/api/auth/session']) {
      const response=await proxyLuthAuthRequest(new Request(origin+path,{method:'POST'}));
      expect(response?.status).toBe(404);
      expect(await response?.json()).toEqual({error:'LEGACY_AUTH_ROUTE_DISABLED'});
    }
    expect(sender).not.toHaveBeenCalled();
  });

  it('ignores env.APP_URL while rejecting untrusted origins and revoked sessions',async()=>{
    const req=new Request(origin+'/api/private',{headers:{cookie}});
    globalThis.fetch=vi.fn(async()=>Response.json({error:'revoked'},{status:401})) as typeof fetch;
    expect(await getLuthSession(req,{})).toBeNull();
    expect(await getLuthSession(req,{APP_URL:'https://other.example'})).toBeNull();
    expect((await authenticateLuthRequest(req,env)).status).toBe(401);
    globalThis.fetch=vi.fn(async()=>Response.json({issuer:'https://luth.blueprint-ninjastudios.workers.dev/api/auth'})) as typeof fetch;
    const okMeta=await handleRootApplicationOAuth(new Request(origin+'/api/auth/oidc/discovery'),{APP_URL:'https://other.example'});
    expect(okMeta?.status).toBe(200);
    const insecure=await handleRootApplicationOAuth(new Request('http://evil.example/api/auth/oidc/start'),{});
    expect(insecure?.status).toBe(503);
  });
});
