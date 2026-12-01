const fs = require('node:fs'), assert = require('node:assert/strict'), vm = require('node:vm');
const { transformSync } = require('esbuild');
const org = '00000000-0000-4000-8000-000000000001';
const id = '00000000-0000-4000-8000-000000000002';
let handler, role = 'admin', mfa = true, status = null, failure = 0, providerCalls = [], claims = 0;
const app = { id, stage:'Rejected', full_name:'Fixture Candidate', email:'fixture@example.test', job_opening_id:'fixture-job' };
const env = { SUPABASE_URL:'https://fixture.example.test', SUPABASE_ANON_KEY:'anon-fixture', SUPABASE_SERVICE_ROLE_KEY:'service-fixture', EMAIL_FROM:'CAGE <hr@example.test>', RESEND_API_KEY:'mail-fixture' };
const service = {
  from: table => {
    let where = {}, changed;
    const q = {
      eq: (key, value) => { where[key] = value; return q; },
      select: () => q,
      update: value => { changed = value; return q; },
      maybeSingle: async () => {
        assert(table === 'profiles' || where.organization_id === org);
        if (table === 'profiles') return {data:{role,active:true,organization_id:org}};
        if (table === 'job_applications') return {data: where.id === id ? app : null};
        if (table === 'job_openings') return {data:{title:'GIS Analyst'}};
        if (table === 'recruitment_rejection_emails') {
          if (changed) { assert.equal(where.attempt_id,'fixture-attempt'); status = changed.status; }
          return {data: status ? {status,sent_at:'2026-12-01T10:00:00Z'} : null};
        }
        throw new Error('Unexpected table');
      },
    }; return q;
  },
  rpc: async (fn, args) => {
    assert.equal(fn,'recruitment_rejection_claim'); assert.equal(args.p_application,id);
    assert.equal(args.p_email,app.email); assert.equal(args.p_org,org); claims++;
    if (status && status !== 'failed') return {data:null};
    status = 'pending'; return {data:'fixture-attempt'};
  },
};
let raw = fs.readFileSync('supabase/functions/send-rejection-email/index.ts','utf8');
raw = raw.replace(/^import .*;$/gm,'');
const js = transformSync(raw,{loader:'ts',target:'es2022'}).code;
vm.runInNewContext(js, {
  Deno:{env:{get:key=>env[key]},serve:fn=>{handler=fn;}}, Request, Response, AbortSignal, TextEncoder, crypto,
  createClient: (_url,key) => key === env.SUPABASE_SERVICE_ROLE_KEY ? service : ({auth:{getUser:async()=>({data:{user:{id:'actor'}}})}}),
  assertStaffMfa: async () => mfa ? null : 'MFA required',
  fetch: async (url, options) => {
    assert.equal(url,'https://api.resend.com/emails'); assert.match(options.headers['Idempotency-Key'],/^cage-rejection-/);
    providerCalls.push(JSON.parse(options.body)); if (failure === -1) throw new Error('timeout');
    return new Response(JSON.stringify(failure ? {error:'fixture'} : {id:'provider-fixture'}),{status:failure || 200});
  }
});
const call = async (action, extra = {}, authorized = true) => handler(new Request('https://fixture.example.test',{
  method:'POST', headers:authorized?{Authorization:'Bearer auth-fixture'}:{},body:JSON.stringify({action,applicationId:id,...extra})
}));
(async () => {
  assert.equal((await call('preview',{},false)).status,401);
  mfa=false; assert.equal((await call('preview')).status,403); mfa=true;
  role='manager'; assert.equal((await call('preview')).status,403); role='admin';
  app.stage='Hired'; assert.equal((await call('send')).status,409); app.stage='Rejected';
  const preview=await (await call('preview')).json(); assert.equal(preview.status,'unsent');
  assert.match(preview.text,/Dear Fixture Candidate/); assert.match(preview.subject,/GIS Analyst/);
  assert.equal(providerCalls.length,0);
  assert.equal((await call('send',{revision:'stale'})).status,409);
  app.email='changed@example.test'; assert.equal((await call('send',{revision:preview.revision})).status,409); app.email='fixture@example.test';
  failure=422; assert.equal((await call('send',{revision:preview.revision})).status,502);
  assert.equal(status,'failed');
  failure=0;
  assert.equal((await call('send',{revision:preview.revision,recipient:'not-the-applicant@example.test'})).status,200);
  assert.equal(status,'sent');
  assert.deepEqual(providerCalls.at(-1).to,['fixture@example.test']);
  assert.equal((await call('send',{revision:preview.revision})).status,409);
  status=null; failure=-1;
  assert.equal((await call('send',{revision:preview.revision})).status,503);
  assert.equal(status,'uncertain');
  assert.equal((await call('send',{revision:preview.revision})).status,409);
  assert.equal(providerCalls.length,3); assert.equal(claims,3);
  console.log('PASS: Edge handler authentication, MFA, status and preview checks, stored recipient only, provider outcomes and no retry after uncertainty.');
})().catch(error=>{ console.error(error); process.exitCode=1; });
