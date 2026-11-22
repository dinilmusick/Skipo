import { createCanonicalApplicationOAuthBff } from '@ultrst-armada/kloks/backend/auth';
import skipoConfig from '../../../skipo.config.json';
import { SKIPO_APPLICATION_ID } from '../../config/applicationIdentity.js';

const publicApi = new Set(['/health','/api/health','/api/public/routes']);
function isPublic(path:string):boolean {
  return publicApi.has(path)||path.startsWith('/api/public/routes/');
}
/** Never proxy legacy login/session or third-party bearer credentials through
 * an app. The sole OAuth handler is the same-origin Kloks application BFF. */
export async function proxyLuthAuthRequest(request:Request):Promise<Response|null> {
  const path=new URL(request.url).pathname;
  if(!path.startsWith('/api/auth/')||
     path.startsWith('/api/auth/oidc/')||
     path==='/api/auth/workspaces'||path.startsWith('/api/auth/storage/'))return null;
  return Response.json({error:'LEGACY_AUTH_ROUTE_DISABLED'},{
    status:404,headers:{'cache-control':'no-store'}});
}
/** Authoritative user principal: Luth decrypts the HttpOnly app session and
 * independently rechecks official access token, user and Better Auth session. */
export async function getLuthSession(
  request:Request,env:Record<string,unknown>={},
){
  try {
    const bff=createCanonicalApplicationOAuthBff(
      request,env,SKIPO_APPLICATION_ID,skipoConfig);
    return await bff.getSession(request);
  } catch { return null; }
}
export async function authenticateLuthRequest(
  request:Request,env:Record<string,unknown>={},
):Promise<{request?:Request;status?:number;error?:string}> {
  const path=new URL(request.url).pathname;
  if((!path.startsWith('/api/')&&path!=='/mcp')||
     request.method==='OPTIONS'||isPublic(path))return {request};
  if(!request.headers.get('cookie'))return {
    status:401,error:'Verified application session required.'};
  const session=await getLuthSession(request,env);
  if(!session?.authenticated||!session.user?.id||!session.session?.id)
    return {status:401,error:'Application OAuth session invalid or expired.'};
  const headers=new Headers(request.headers);
  for(const key of ['x-user-id','x-user-email','x-session-id','x-user-role',
    'x-app-id','authorization'])headers.delete(key);
  headers.set('x-user-id',session.user.id);
  headers.set('x-user-email',session.user.email||'');
  headers.set('x-session-id',session.session.id);
  headers.set('x-user-role','user');
  headers.set('x-app-id',SKIPO_APPLICATION_ID);
  return {request:new Request(request,{headers})};
}

/** General-purpose app-side guard for generated external interfaces. */
export async function requireLuthSession(
  request:Request,env:Record<string,unknown>={},
) {
  const session=await getLuthSession(request,env);
  if(session?.authenticated && session.user?.id) return session;
  throw Response.json({error:'AUTHENTICATION_REQUIRED'},{
    status:401,headers:{'cache-control':'no-store'}});
}
