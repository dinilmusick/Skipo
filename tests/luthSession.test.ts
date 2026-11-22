import {afterEach,describe,expect,it,vi} from 'vitest';
import {authenticateLuthRequest,proxyLuthAuthRequest}
  from '../scaffolds/vite/src/backend/auth/luthSession';
import {SKIPO_APPLICATION_ID}
  from '../scaffolds/vite/src/config/applicationIdentity';

const origin='https://app.example.test';
const env={APP_URL:origin};
const envelope='s1.'+'a'.repeat(16)+'.'+'b'.repeat(64);
const cookie='__Host-ultrst_oidc_session='+envelope;

afterEach(()=>vi.unstubAllGlobals());

describe('Skipo Vite official HttpOnly Luth OAuth boundary',()=>{
  it('rejects missing credentials before network access',async()=>{
    const sender=vi.fn();
    vi.stubGlobal('fetch',sender);
    const result=await authenticateLuthRequest(
      new Request(origin+'/api/workspaces'),env);
    expect(result.status).toBe(401);
    expect(sender).not.toHaveBeenCalled();
  });
  it('gets the current registered principal from Luth, never request identity headers',async()=>{
    const sender=vi.fn(async(input:RequestInfo|URL,init?:RequestInit)=>{
      expect(String(input)).toContain('/api/app-session/v1/inspect');
      expect(JSON.parse(String(init?.body))).toMatchObject({origin,envelope});
      return Response.json({authenticated:true,
        user:{id:'verified-user',email:'verified@example.test',name:'Verified'},
        session:{id:'trusted-session',expiresAt:new Date(Date.now()+3600_000).toISOString()},
      });
    });
    vi.stubGlobal('fetch',sender);
    const request=new Request(origin+'/api/workspaces',{
      headers:{cookie,authorization:'Bearer attacker-input',
        'x-user-id':'attacker-user','x-user-role':'admin','x-app-id':'attacker-app'},
    });
    const result=await authenticateLuthRequest(request,env);
    expect(result.status).toBeUndefined();
    const headers=new Headers(result.request?.headers);
    expect(headers.get('x-user-id')).toBe('verified-user');
    expect(headers.get('x-user-email')).toBe('verified@example.test');
    expect(headers.get('x-session-id')).toBe('trusted-session');
    expect(headers.get('x-app-id')).toBe(SKIPO_APPLICATION_ID);
    expect(headers.get('x-user-role')).toBe('user');
    expect(headers.get('authorization')).toBeNull();
    expect(sender).toHaveBeenCalledTimes(1);
  });
  it('never authenticates static assets or health checks unnecessarily',async()=>{
    const sender=vi.fn();
    vi.stubGlobal('fetch',sender);
    const a=await authenticateLuthRequest(new Request(origin+'/assets/app.js'),env);
    const b=await authenticateLuthRequest(new Request(origin+'/api/health'),env);
    expect(a.request).toBeDefined();
    expect(b.request).toBeDefined();
    expect(sender).not.toHaveBeenCalled();
  });
  it('does not restore a legacy login proxy or expose bearer tokens',async()=>{
    const sender=vi.fn();
    vi.stubGlobal('fetch',sender);
    const request=new Request(origin+'/api/auth/login',{
      method:'POST',headers:{'content-type':'application/json',origin},
      body:JSON.stringify({email:'user@example.test',password:'not-real'}),
    });
    const response=await proxyLuthAuthRequest(request);
    expect(response?.status).toBe(404);
    expect(await response?.json()).toEqual({error:'LEGACY_AUTH_ROUTE_DISABLED'});
    expect(sender).not.toHaveBeenCalled();
  });
  it('fails closed for old administrator login and unauthorized revoked session',async()=>{
    const sender=vi.fn(async()=>Response.json({error:'expired'},{status:401}));
    vi.stubGlobal('fetch',sender);
    const forbidden=await proxyLuthAuthRequest(
      new Request(origin+'/api/auth/admin/login',{method:'POST'}));
    expect(forbidden?.status).toBe(404);
    const rejected=await authenticateLuthRequest(new Request(
      origin+'/api/workspaces',{headers:{cookie}}),env);
    expect(rejected.status).toBe(401);
    const mismatched=await authenticateLuthRequest(new Request(
      origin+'/api/workspaces',{headers:{cookie}}),{APP_URL:'https://another.test'});
    expect(mismatched.status).toBe(401);
  });
});
