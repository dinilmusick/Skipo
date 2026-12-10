import { describe, it, expect, vi } from 'vitest';
import { CapabilityRegistry } from '../src/backend/external/registry.js';
import { createMcpHandler } from '../src/backend/external/mcpAdapter.js';
const inputSchema={type:'object' as const,additionalProperties:false};
const outputSchema={type:'object' as const,properties:{ok:{type:'boolean' as const}},required:['ok'],additionalProperties:false};
const setup=(authenticated:boolean)=>{
  const execute=vi.fn(async()=>({ok:true}));
  const registry=new CapabilityRegistry({execute},[{id:'test.ping',description:'Authenticated ping',inputSchema,outputSchema,invocation:{serviceId:'test',operationId:'ping'},access:'authenticated',moduleId:'system',stateRead:true}]);
  return {execute,handler:createMcpHandler({registry,authenticate:async()=>authenticated?{userId:'verified'}:null})};
};
const request=(method:string,id:number,pathname='/mcp')=>new Request('https://example.test'+pathname,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id,method,params:method==='tools/call'?{name:'skipo_module_system',arguments:{operation:'test.ping',input:{}}}:{}})});
describe('MCP OAuth protected resource interoperability',()=>{
  it.each(['/mcp','/api/mcp'])('serves RFC 9728 metadata and a token-discovery challenge for %s',async(path)=>{
    const {handler,execute}=setup(false);
    const challenged=await handler(request('tools/list',1,path));
    expect(challenged?.status).toBe(401);
    expect(challenged?.headers.get('www-authenticate')).toBe('Bearer resource_metadata="https://example.test/.well-known/oauth-protected-resource"');
    expect(challenged?.headers.get('cache-control')).toBe('no-store');
    const metadata=await handler(new Request('https://example.test/.well-known/oauth-protected-resource'+path));
    expect(metadata?.status).toBe(200);
    const body=await metadata!.json();
    expect(body.resource).toBe('https://example.test');
    expect(body.authorization_servers).toEqual(['https://luth.blueprint-ninjastudios.workers.dev/api/auth']);
    expect(body.bearer_methods_supported).toEqual(['header']);
    const base=await handler(new Request('https://example.test/.well-known/oauth-protected-resource'));
    expect((await base!.json()).resource).toBe(body.resource);
    const deniedCall=await handler(request('tools/call',2,path));
    expect(deniedCall?.status).toBe(401);
    expect(execute).not.toHaveBeenCalled();
  });
  it('prevents metadata method confusion and anonymous authorization bypass',async()=>{
    const {handler,execute}=setup(false);
    expect((await handler(new Request('https://example.test/.well-known/oauth-protected-resource/mcp',{method:'POST'})))?.status).toBe(405);
    expect((await handler(request('tools/list',2)))?.status).toBe(401);
    expect((await handler(request('tools/call',3)))?.status).toBe(401);
    expect(execute).not.toHaveBeenCalled();
  });
  it('keeps verified first-party or bearer principals authorized to discover and call constant module tools',async()=>{
    const {handler,execute}=setup(true);
    const list=await handler(request('tools/list',1));
    expect(list?.status).toBe(200);
    const names=(await list!.json()).result.tools.map((tool:{name:string})=>tool.name);
    expect(names).toEqual(['skipo_module_main','skipo_module_workspaces','skipo_module_auth','skipo_module_settings','skipo_module_system']);
    const call=await handler(request('tools/call',2));
    expect(call?.status).toBe(200);
    expect((await call!.json()).result.structuredContent).toEqual({ok:true});
    expect(execute).toHaveBeenCalledOnce();
  });
});
