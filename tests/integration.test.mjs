import assert from "node:assert/strict";
import {after,before,test} from "node:test";
import {randomUUID} from "node:crypto";
import {PostgresPlacement,S3Objects,install} from "@fjell/placement";
import {lab,profile,registration,season} from "../examples/lab.mjs";

let env,objects;
before(async()=>{
 env=await lab();
 await install(env.pool);
 objects=new S3Objects(env.client,env.bucket);
});
after(async()=>await env?.close());
const fresh = ()=>randomUUID();
const open = (scope,opts={},store=objects)=>new PostgresPlacement(env.pool,store,profile,{scope,warm:true,...opts});
test("cold season reads warm only a roster and can still fetch every full field", async()=>{
 const events=[];
 const db=open(fresh(),{onEvent:event=>events.push(event)});
 const local=await db.create(season);
 const roster=await db.view(registration,"roster");
 assert.deepEqual(roster.value.fields,{shirt:7,position:"Forward"});
 assert.equal(local.revision,1);
 let status=await db.begin(local,{retentionSeconds:1});
 for (const phase of ["copied","verified","cold"]) {
   status=await db.step(status);
   assert.equal(status.phase,phase);
   assert.equal(status.revision,1);
 }
 assert.deepEqual(await db.view(registration,"roster"),roster);
 assert.ok(events.at(-1).bytes<256);
 assert.equal(events.at(-1).kind,"range");
 assert.deepEqual(await db.view(registration,"roster"),roster);
 assert.equal(events.at(-1).kind,"hit");
 assert.deepEqual(await db.get(registration),{value:season[3],revision:1});
 assert.ok(events.at(-1).bytes>70_000);
 await db.rollback(status);
 assert.deepEqual(await db.view(registration,"roster"),roster);
});
