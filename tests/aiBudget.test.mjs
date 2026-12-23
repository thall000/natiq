import test from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { initBudget, reserveBudget } from "../lib/aiBudget.mjs";

const now = 100_000_000;
const limits = {day:4,minute:2,visitor:3,conversation:3};
async function setup() {
  const client = createClient({url:":memory:"});
  await initBudget(client);
  return client;
}
const reserve = (client, overrides={}) => reserveBudget(client,{scope:"chat",purpose:"conversation",visitor:"a",now,limits,...overrides});
test("atomic simultaneous requests cannot exceed the minute budget", async () => {
  const client=await setup();
  const outcomes=await Promise.all(Array.from({length:5},(_,i)=>reserve(client,{visitor:String(i)})));
  assert.equal(outcomes.filter(x=>x.allowed).length,2);
  assert.ok(outcomes.filter(x=>!x.allowed).every(x=>x.reason==="budget_minute"));
  client.close();
});
test("daily reserve protects feedback, and audio has a separate pool",async()=>{
  const client=await setup();
  for(let i=0;i<3;i++) assert.equal((await reserve(client,{now:now+i*61000,visitor:String(i)})).allowed,true);
  assert.equal((await reserve(client,{now:now+183000,visitor:"new"})).reason,"budget_day");
  assert.equal((await reserve(client,{purpose:"feedback",now:now+183000})).allowed,true);
  assert.equal((await reserve(client,{purpose:"feedback",now:now+244000})).reason,"budget_day");
  assert.equal((await reserve(client,{scope:"audio",purpose:"transcribe",now:now+244000})).allowed,true);
  client.close();
});
test("visitor limit rolls off after 24 hours",async()=>{
  const client=await setup();
  for(let i=0;i<3;i++) assert.equal((await reserve(client,{purpose:"feedback",now:now+i*61000})).allowed,true);
  assert.equal((await reserve(client,{purpose:"feedback",now:now+183000})).reason,"budget_visitor");
  assert.equal((await reserve(client,{purpose:"feedback",now:now+86400001})).allowed,true);
  client.close();
});
