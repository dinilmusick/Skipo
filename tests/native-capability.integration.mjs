import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createSocket } from 'node:dgram';
import { randomUUID } from 'node:crypto';
import {
  NativeUdpBeacon, parsePeerBeacon, NativeCapabilityHost, NativeCapabilityError,
  invokeNativeCapability, isPrivatePeerIp,
} from './nodeBeacon.mjs';

const cert = readFileSync(process.env.SKIPO_TLS_CERT, 'utf8');
const key = readFileSync(process.env.SKIPO_TLS_KEY, 'utf8');
const token = 'luth-opaque-token-1234567890';
const userId = 'user-1';
const workspaceId = 'workspace-1';
const request = (options = {}) => ({
  targetAppId: 'aiko', callerAppId: 'brwlr', workspaceId, userId,
  operation: 'workflow.read', input: { item: 1 }, token,
  requestId: randomUUID(), effect: 'read', discoveryTimeoutMs: 20,
  transportTimeoutMs: 700,
  resolveRankedCloudCandidates: async () => [], ...options,
});
const approve = async ({ token: presented, ...intent }) => ({
  ...intent, active: presented === token, granted: true, revoked: false,
});
const cloud = [{ appId: 'aiko', url: 'https://first.example/', verified: true, eligible: true },
  { appId: 'aiko', url: 'https://second.example/', verified: true, eligible: true }];

await test('beacon parser enforces private observed socket address, optional bounded port and no trust', () => {
  const instanceId = randomUUID(); const own = randomUUID();
  const packet = { kind: 'skipo.peer.v1', appId: 'aiko', instanceId, sentAt: Date.now(), capabilityPort: 43210 };
  const parse = (x, address = '127.0.0.1') =>
    parsePeerBeacon(Buffer.from(JSON.stringify(x)), address, own);
  assert.equal(parse(packet).capabilityPort, 43210);
  assert.equal(parse(packet).trusted, false);
  assert.equal(parse(packet, '8.8.8.8'), null);
  assert.equal(parse(packet, '192.168.1.12').appId, 'aiko');
  assert.equal(parse({ ...packet, capabilityPort: 80 }), null);
  assert.equal(parse({ ...packet, capabilityPort: '1234' }), null);
  assert.equal(parse({ ...packet, sentAt: Date.now()-70000 }), null);
  assert.equal(parse({ ...packet, instanceId: own }), null);
  assert.equal(parse({ ...packet, appId: '../bad' }), null);
  assert.equal(isPrivatePeerIp('::ffff:127.0.0.1'), false);
  assert.equal(isPrivatePeerIp('239.255.42.99'), false);
  assert.throws(() => new NativeUdpBeacon({appId:'aiko', capabilityPort: 80}));
});

await test('actual UDP loopback discovery + paired TLS invocation + idempotency conflict', async () => {
  let calls = 0;
  const host = new NativeCapabilityHost({appId:'aiko', tlsKey:key, tlsCert:cert,
    authorize:approve, dispatch:async ({operation, input, context}) => {
      calls += 1;
      return { operation, value: input.item + 1, owner: context.userId };
    }});
  const { port } = await host.start();
  const listener = new NativeUdpBeacon({appId:'brwlr',port:47429});
  const sender = createSocket('udp4');
  try {
    await listener.start();
    const instanceId = randomUUID();
    const beacon = Buffer.from(JSON.stringify({kind:'skipo.peer.v1',appId:'aiko',
      instanceId, sentAt:Date.now(), capabilityPort:port}));
    await new Promise((resolve,reject) => sender.send(beacon,listener.port,'127.0.0.1',e=>e?reject(e):resolve()));
    for(let i=0;i<30 && listener.getPeers().length===0;i++) await new Promise(r=>setTimeout(r,10));
    assert.equal(listener.getPeers().length,1,'real directed UDP packet must be received');
    const pairings = new Map([[instanceId, {instanceId,appId:'aiko',capabilityPort:port,
      caPem:cert,serverName:'localhost'}]]);
    const req = request({ discovery:listener, pairings });
    const a = await invokeNativeCapability(req);
    const b = await invokeNativeCapability(req);
    assert.deepEqual(a, {operation:'workflow.read',value:2,owner:'user-1'});
    assert.deepEqual(b,a);
    assert.equal(calls,1,'duplicate requestId executes once');
    await assert.rejects(() => invokeNativeCapability({...req,input:{item:9}}),
      e=>e instanceof NativeCapabilityError && e.status===409);
    assert.equal(calls,1);
  } finally { sender.close(); await listener.stop(); await host.stop(); }
});

await test('Luth target denial and revocation are terminal; do not fall back to cloud', async () => {
  for (const mode of ['denied', 'revoked', 'wrong_audience', 'wrong_user', 'wrong_workspace']) {
    const host = new NativeCapabilityHost({appId:'aiko',tlsKey:key,tlsCert:cert,
      authorize:async intent=>({ ...await approve(intent),granted:mode!=='denied',
        revoked:mode==='revoked', audience:mode==='wrong_audience'?'other':intent.audience,
        userId:mode==='wrong_user'?'other-user':intent.userId,
        workspaceId:mode==='wrong_workspace'?'other-workspace':intent.workspaceId }),
      dispatch:async()=>{ throw new Error('must not execute'); }});
    const {port}=await host.start(); let cloudCalls=0;
    const instanceId=randomUUID();
    const discovery={getPeers:()=>[{appId:'aiko',instanceId,capabilityPort:port,
      observedAddress:'127.0.0.1',lastSeen:Date.now()}]};
    const pairings=new Map([[instanceId,{instanceId,appId:'aiko',capabilityPort:port,
      caPem:cert,serverName:'localhost'}]]);
    try {
      await assert.rejects(()=>invokeNativeCapability(request({discovery,pairings,
        resolveRankedCloudCandidates:async()=>{cloudCalls++;return cloud;}})),
        e=>e instanceof NativeCapabilityError&&e.status===403);
      assert.equal(cloudCalls,0);
    } finally {await host.stop();}
  }
});

await test('unpaired local metadata cannot authorize; cloud registry order preserved', async () => {
  const paths=[];
  const instanceId=randomUUID();
  const result=await invokeNativeCapability(request({
    discovery:{getPeers:()=>[{appId:'aiko',instanceId,observedAddress:'127.0.0.1',
      capabilityPort:41421,lastSeen:Date.now()}]},
    resolveRankedCloudCandidates:async()=>cloud,
    invokeTransport:async options=>{ paths.push(options.host);if(paths.length===1)
      throw new NativeCapabilityError('unavailable',{code:'UNAVAILABLE',unavailable:true,uncertain:false});
      return {success:true}; },
  }));
  assert.deepEqual(paths,['first.example','second.example']);
  assert.deepEqual(result,{success:true});
});

await test('unreachable paired local peer falls through to ranked cloud', async () => {
  const instanceId=randomUUID(); let cloudInvoked=0;
  const discovery={getPeers:()=>[{appId:'aiko',instanceId,capabilityPort:49991,
    observedAddress:'127.0.0.1',lastSeen:Date.now()}]};
  const pairings=new Map([[instanceId,{instanceId,appId:'aiko',capabilityPort:49991,
    caPem:cert,serverName:'localhost'}]]);
  const output=await invokeNativeCapability(request({ discovery,pairings,
    resolveRankedCloudCandidates:async()=>cloud,
    invokeTransport:async options=>{
      if(options.caPem) throw new NativeCapabilityError('refused',
        {code:'ECONNREFUSED',unavailable:true,uncertain:false});
      cloudInvoked++;return {via:'cloud'};
    }}));
  assert.deepEqual(output,{via:'cloud'});
  assert.equal(cloudInvoked,1);
});

await test('ambiguous write timeout never retries; readonly timeout may escalate', async () => {
  let attempts=0;
  const flaky=async()=>{attempts++;
    if(attempts===1)throw new NativeCapabilityError('timeout',
      {code:'ETIMEDOUT',unavailable:true,uncertain:true});
    return {ok:true};};
  await assert.rejects(()=>invokeNativeCapability(request({effect:'write',
    resolveRankedCloudCandidates:async()=>cloud,invokeTransport:flaky})),
    e=>e.code==='ETIMEDOUT');
  assert.equal(attempts,1);
  const output=await invokeNativeCapability(request({effect:'read',
    resolveRankedCloudCandidates:async()=>cloud,invokeTransport:flaky}));
  assert.deepEqual(output,{ok:true});
});

await test('malformed cloud endpoint and pinned pairing conflict fail closed', async () => {
  await assert.rejects(()=>invokeNativeCapability(request({
    resolveRankedCloudCandidates:async()=>[{...cloud[0],url:'http://first.example/'}],
    invokeTransport:async()=>({ok:true}),
  })), e=>e.code==='INVALID_TARGET');
  let calls=0;const instanceId=randomUUID();
  await assert.rejects(()=>invokeNativeCapability(request({
    discovery:{getPeers:()=>[{appId:'aiko',instanceId,capabilityPort:45001,
      observedAddress:'127.0.0.1',lastSeen:Date.now()}]},
    pairings:new Map([[instanceId,{instanceId,appId:'aiko',capabilityPort:45002,
      caPem:cert,serverName:'localhost'}]]),
    resolveRankedCloudCandidates:async()=>{calls++;return cloud;},
  })), e=>e.code==='INVALID_TARGET');
  assert.equal(calls,0);
});

await test('a TLS identity mismatch is terminal; never downgrade to unpinned cloud', async () => {
  const host=new NativeCapabilityHost({appId:'aiko',tlsKey:key,tlsCert:cert,
    authorize:approve,dispatch:async()=>({ok:true})});
  const {port}=await host.start();let cloudCalls=0;
  const instanceId=randomUUID();
  const discovery={getPeers:()=>[{appId:'aiko',instanceId,capabilityPort:port,
    observedAddress:'127.0.0.1',lastSeen:Date.now()}]};
  const pairings=new Map([[instanceId,{instanceId,appId:'aiko',capabilityPort:port,
    caPem:cert,serverName:'wrong-host.example'}]]);
  try {
    await assert.rejects(()=>invokeNativeCapability(request({discovery,pairings,
      resolveRankedCloudCandidates:async()=>{cloudCalls++;return cloud;}})),
      e=>e instanceof NativeCapabilityError && !e.unavailable);
    assert.equal(cloudCalls,0);
  } finally {await host.stop();}
});