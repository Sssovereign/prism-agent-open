import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { ApiError, v1Conditional } from '../web/api.js';
import { ResearchFeed, type ResearchFeedState } from '../web/view-model/researchFeed.js';

const state:ResearchFeedState={runId:'run-a',status:'running',revision:0,connected:true,visible:true,online:true};
async function advance(t:TestContext,ms:number){
  t.mock.timers.tick(ms);
  for(let i=0;i<5;i++)await Promise.resolve();
}
function clock(t:TestContext){t.mock.timers.enable({apis:['setTimeout','Date'],now:0});}

test('research feed: connected idle has zero polls, updates coalesce, 304 keeps the same snapshot',async t=>{
 clock(t);
 const hits:Array<{id:string;tag:string|null}>=[],snapshots:Array<string|null>=[];
 const feed=new ResearchFeed<string>({read:async(id,tag)=>{hits.push({id,tag});return hits.length===1?{notModified:false,data:'original',etag:'tag-a'}:{notModified:true};},replace:data=>snapshots.push(data),error:()=>{}});
 t.after(()=>feed.dispose());
 feed.update(state);await advance(t,80);
 assert.deepEqual(hits,[{id:'run-a',tag:null}]);
 await advance(t,30_000);assert.equal(hits.length,1);
 for(let i=1;i<=7;i++)feed.update({...state,revision:i});
 await advance(t,80);
 assert.deepEqual(hits.at(-1),{id:'run-a',tag:'tag-a'});
 assert.deepEqual(snapshots,[null,'original']);
 await advance(t,30_000);assert.equal(hits.length,2);
});

test('research feed: disconnected mode uses validators, hides offline, and final delivery stops polling',async t=>{
 clock(t);
 const tags:Array<string|null>=[];let count=0;
 const latest:Array<string|null>=[];
 const feed=new ResearchFeed<string>({read:async(_id,tag)=>{tags.push(tag);count++;return count===1?{notModified:false,data:'running',etag:'v1'}:count===4?{notModified:false,data:'complete',etag:'v2'}:{notModified:true};},replace:v=>latest.push(v),error:()=>{}});
 t.after(()=>feed.dispose());
 feed.update({...state,connected:false});await advance(t,80);
 await advance(t,6_000);assert.deepEqual(tags,[null,'v1']);
 feed.update({...state,connected:false,visible:false});await advance(t,30000);assert.equal(tags.length,2);
 feed.update({...state,connected:false,online:false,visible:true});await advance(t,30000);assert.equal(tags.length,2);
 feed.update(state);await advance(t,80);assert.equal(tags.length,3);
 feed.update({...state,status:'succeeded',connected:false});await advance(t,80);assert.equal(tags.length,4);
 await advance(t,35000);assert.equal(tags.length,4);
 assert.deepEqual(latest,[null,'running','complete']);
});

test('research feed: one request at a time, abort on navigation, reject late data even if transport ignores abort',async t=>{
 clock(t);
 type Result={notModified:false;etag:string;data:string};
 const pending:Array<{id:string;signal:AbortSignal;resolve:(value:Result)=>void}>=[],snapshots:Array<string|null>=[];
 const feed=new ResearchFeed<string>({read:(id,_tag,signal)=>new Promise<Result>(resolve=>pending.push({id,signal,resolve})),replace:v=>snapshots.push(v),error:()=>{}});
 t.after(()=>feed.dispose());
 feed.update(state);await advance(t,80);
 feed.update({...state,revision:1});feed.refresh();await advance(t,2500);
 assert.equal(pending.length,1);
 feed.update({...state,runId:'run-b'});assert.ok(pending[0]?.signal.aborted);
 await advance(t,80);
 pending[1]!.resolve({notModified:false,etag:'b',data:'run-b'});
 pending[0]!.resolve({notModified:false,etag:'a',data:'STALE'});
 await advance(t,0);
 assert.deepEqual(snapshots,[null,null,'run-b']);
 feed.refresh();await advance(t,80);feed.dispose();
 assert.ok(pending[2]?.signal.aborted);
 pending[2]!.resolve({notModified:false,etag:'oops',data:'disposed'});await advance(t,30_000);
 assert.deepEqual(snapshots,[null,null,'run-b']);
});

test('research feed: transient errors preserve last data, denied requests purge it and stop',async t=>{
 clock(t);
 const vals:Array<string|null>=[],errors:unknown[]=[];let i=0;
 const feed=new ResearchFeed<string>({read:async()=>{i++;if(i===1)return{notModified:false,etag:'v1',data:'visible'};throw i===2?new ApiError('INTERNAL_ERROR','temporary',500):new ApiError('AUTH_REQUIRED','signed out',401);},replace:v=>vals.push(v),error:x=>errors.push(x)});
 t.after(()=>feed.dispose());
 feed.update(state);await advance(t,80);
 feed.update({...state,revision:1});await advance(t,80);
 assert.equal(vals.at(-1),'visible');assert.equal((errors.at(-1) as Error).message,'temporary');
 await advance(t,2000);assert.equal(vals.at(-1),null);assert.equal((errors.at(-1) as Error).message,'signed out');
 feed.update({...state,revision:2});await advance(t,120_000);
 assert.equal(i,3);
});

test('v1 conditional request sends validator, accepts empty 304, and still treats 401 as failed auth',async t=>{
 const inits:RequestInit[]=[];
 t.mock.method(globalThis,'fetch',async(_url:string,init:RequestInit)=>{
  inits.push(init);return inits.length===1?new Response(null,{status:304}):new Response(JSON.stringify({error:{code:'AUTH_REQUIRED',message:'需要登录'}}),{status:401});
 });
 const signal=new AbortController().signal;
 assert.deepEqual(await v1Conditional('/fixture','W/"x"',signal),{notModified:true});
 assert.equal(new Headers(inits[0]?.headers).get('If-None-Match'),'W/"x"');
 assert.equal(inits[0]?.cache,'no-store');assert.equal(inits[0]?.signal,signal);
 await assert.rejects(v1Conditional('/fixture','W/"x"',signal), (e:unknown)=>e instanceof ApiError&&e.status===401);
});
