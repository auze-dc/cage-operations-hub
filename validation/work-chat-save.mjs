// Run with PGlite 0.3.16 installed in the directory named by CAGE_TEST_MODULES.
import { createRequire } from 'node:module';
const require=createRequire(import.meta.url);
const {PGlite}=require(process.env.CAGE_TEST_MODULES ? process.env.CAGE_TEST_MODULES+'/@electric-sql/pglite' : '@electric-sql/pglite');
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {performance} from 'node:perf_hooks';
const d = new PGlite();
const a='00000000-0000-4000-8000-000000000001',b='00000000-0000-4000-8000-000000000002',c='00000000-0000-4000-8000-000000000003',o='00000000-0000-4000-8000-000000000004';
await d.exec(`
create schema auth;
create function auth.uid() returns uuid language sql as 'select nullif(current_setting(''test.uid'',true),'''')::uuid';
create table workspace_states (organization_id uuid,data jsonb,updated_by uuid);
create table profiles (id uuid,organization_id uuid, active bool,full_name text,role text,member text);
create table module_access (user_id uuid,module text,access text);
create table record_deletion_log (organization_id uuid,actor_id uuid,kind text,record_id text);
create table chat_receipts (organization_id uuid,message_id text,thread_id text,sender_id uuid,recipient_id uuid,recipient_name text, unique (message_id,recipient_id));
create table personal_notifications (user_id uuid,title text,body text,target_view text,target_id text,event_key text unique);
create function staff_member_id(u uuid) returns text language sql stable as 'select member from profiles where id=u';
create function collaboration_thread(t text,j jsonb) returns text language sql as 'select t';
create function is_admin() returns bool language sql as 'select false';
create function collaboration_validate_members(j jsonb,o uuid) returns void language plpgsql as 'begin return; end';
create function record_visible(k text,v jsonb,j jsonb,u uuid default auth.uid()) returns bool language sql as $$select case when v->>'thread' like 'direct:%' then exists(select 1 from jsonb_array_elements(j->'chatGroups') g where g->>'id'=v->>'thread' and g->'members' ? staff_member_id(u)) else true end$$;
insert into profiles values ('${a}','${o}',true,'Test Alice','staff','alice'),('${b}','${o}',true,'Test Bob','staff','bob'),('${c}','${o}',true,'Test Chris','staff','chris');
select set_config('test.uid','${a}',false);
`);
const cases=[['aa_preserve_message_read_state','preserve_message_read_state',false],['collaboration_validate_workspace','collaboration_validate_workspace',false],['expand_chat_all_mentions','expand_chat_all_mentions',false],['validate_private_staff_chat','validate_private_staff_chat',false],['relevant_work_notifications','notify_relevant_work',true],['zz_capture_chat_receipts','capture_chat_receipts',true]];
const thread='direct:alice:bob';
const history=Array.from({length:1036},(_,i)=>({id:'msg-old-'+i,thread,sender:'alice',type:'Update',text:'Synthetic archived '+i+' '+'.'.repeat(130),unread:i===0,mentions:[]}));
const start={messages:history,chatGroups:[{id:thread,type:'direct',members:['alice','bob'],createdBy:'alice'}]};
const message={id:'msg-new',thread,sender:'alice',text:'Test @all',type:'Update',replyTo:'msg-old-0',mentions:[]};
await d.exec(fs.readFileSync(new URL('../supabase/migrations/20261209113024_work_chat_save_timeout_recovery.sql',import.meta.url),'utf8'));
for(const [tg,fn,after] of cases) await d.exec(`create trigger ${tg} ${after?'after':'before'} update on workspace_states for each row execute function ${fn}();`);
async function reset(){
 await d.exec('truncate workspace_states, chat_receipts, personal_notifications');
 await d.query('insert into workspace_states values ($1,$2,$3)',[o,start,a]);
}
const select=async(sql)=> (await d.query(sql)).rows;
const append=async(m)=>d.query("update workspace_states set data=jsonb_set(data,'{messages}',(data->'messages')||jsonb_build_array($1::jsonb))",[JSON.stringify(m)]);
async function successful(){
 await reset();
 const t=performance.now(); await append(message); const elapsed=performance.now()-t;
 const [{messages}]=await select("select data->'messages' as messages from workspace_states");
 assert.deepEqual(messages.slice(0,-1),history);
 assert.deepEqual(messages.at(-1),{...message,mentions:['bob']});
 const receipts=await select('select message_id,recipient_id from chat_receipts order by message_id,recipient_id');
 const notices=await select('select user_id,event_key from personal_notifications order by event_key');
 assert.deepEqual(receipts,[{message_id:message.id,recipient_id:b}]); assert.equal(notices.length,1);assert.equal(notices[0].user_id,b);
 await d.exec("update workspace_states set data=jsonb_set(data,'{messages,0,unread}','false')");
 assert.equal((await select("select data#>'{messages,0,unread}' unread from workspace_states"))[0].unread,true);
 assert.equal((await select("select count(*)::int n from chat_receipts"))[0].n,1);
 return {receipts,notices,elapsed};
}
const {elapsed}=await successful();
await assert.rejects(append({...message,id:'msg-bad',replyTo:'missing'}),/Reply must reference/);
await d.query("select set_config('test.uid',$1,false)",[c]);
await assert.rejects(append({...message,id:'msg-outsider',sender:'chris',replyTo:null}),/cannot send to this private conversation/i);
await d.query("select set_config('test.uid',$1,false)",[a]);
await assert.rejects(d.exec("update workspace_states set data=jsonb_set(data,'{messages,0,text}','\"changed\"')"),/cannot be altered/);
await assert.rejects(d.exec("update workspace_states set data=jsonb_set(data,'{messages}',(data->'messages')-0)"),/Only your own messages can be deleted/);
console.log('PASS: same receipt and notice, @all, reply, read flag, and access guards. Synthetic 1,036-message save:',Math.round(elapsed),'ms.');
await d.close();
