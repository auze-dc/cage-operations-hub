const fs = require('node:fs'), assert = require('node:assert/strict'), { PGlite } = require('@electric-sql/pglite');
const ids = Array.from({length: 7}, (_, i) => `00000000-0000-4000-8000-00000000000${i+1}`);
const [org, other, admin, hr, vacancy, application, foreignVacancy] = ids;
(async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      create role anon; create role authenticated; create role service_role bypassrls;
      create table organizations (id uuid primary key);
      create table profiles (id uuid primary key, organization_id uuid, role text, active boolean);
      create table job_openings (id uuid primary key, organization_id uuid, title text);
      create table job_applications (id uuid primary key, job_opening_id uuid, organization_id uuid, full_name text, email text, stage text);
      insert into organizations values ('${org}'), ('${other}');
      insert into profiles values ('${admin}', '${org}', 'admin', true), ('${hr}', '${org}', 'hr', true);
      insert into job_openings values ('${vacancy}', '${org}', 'GIS Analyst'), ('${foreignVacancy}', '${other}', 'GIS Analyst');
      insert into job_applications values ('${application}', '${vacancy}', '${org}', 'Fixture Candidate', 'fixture@example.test', 'Screening');
      grant select, update on job_applications to service_role;
      grant select, update on job_openings, profiles to service_role;
    `);
    await db.exec(fs.readFileSync('supabase/migrations/20261201112959_recruitment_rejection_email.sql', 'utf8'));
    const sig = 'public.recruitment_rejection_claim(uuid,uuid,uuid,uuid,text,text,text)';
    const privileges = await db.query(`select has_function_privilege('authenticated','${sig}','execute') as staff,
      has_function_privilege('anon','${sig}','execute') as anon,
      has_table_privilege('authenticated','public.recruitment_rejection_emails','select') as records`);
    assert.deepEqual(privileges.rows[0], {staff:false,anon:false,records:false});
    await db.exec('set role service_role');
    const claim = async (actor=admin, orgId=org, email='fixture@example.test') => (await db.query(
      'select public.recruitment_rejection_claim($1,$2,$3,$4,$5,$6,$7) as result',
      [actor,orgId,application,vacancy,'Fixture Candidate',email,'GIS Analyst'])).rows[0].result;
    const stage = async name => db.query('update job_applications set stage=$1 where id=$2',[name,application]);
    assert.equal(await claim(), null);
    await stage('Rejected');
    assert.equal((await db.query('select count(*)::int as n from recruitment_rejection_emails')).rows[0].n,0);
    assert.equal(await claim(hr), null);
    assert.equal(await claim(admin, other), null);
    assert.equal(await claim(admin, org, 'outdated@example.test'), null);
    const outcomes = await Promise.all([claim(), claim()]);
    assert.equal(outcomes.filter(Boolean).length,1);
    await db.exec("update recruitment_rejection_emails set status='uncertain'");
    assert.equal(await claim(), null);
    await db.exec("update recruitment_rejection_emails set status='failed'");
    const retry = await claim();
    assert(retry && !outcomes.includes(retry));
    await db.exec("update recruitment_rejection_emails set status='sent', provider_id='fake-provider', sent_at=now()");
    assert.equal(await claim(), null);
    console.log('PASS: database rejects unprivileged, foreign, changed or unselected targets; one delivery claim per application, with safe failure-only retries.');
  } finally { await db.close(); }
})().catch(error => { console.error(error); process.exitCode=1; });
