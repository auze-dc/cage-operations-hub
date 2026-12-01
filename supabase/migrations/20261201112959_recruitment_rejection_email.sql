-- One dispatch record per application. No stage-change trigger and no automatic retries.
create table public.recruitment_rejection_emails (
  application_id uuid primary key references public.job_applications(id) on delete cascade,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  requested_by uuid references public.profiles(id) on delete set null,
  requested_at timestamptz not null default now(),
  attempt_id uuid not null default gen_random_uuid(),
  status text not null default 'pending' check (status in ('pending','sent','failed','uncertain')),
  sent_at timestamptz,
  provider_id text,
  check ((status = 'sent') = (sent_at is not null and provider_id is not null))
);

alter table public.recruitment_rejection_emails enable row level security;
revoke all on public.recruitment_rejection_emails from public, anon, authenticated;
grant select, insert, update on public.recruitment_rejection_emails to service_role;

create function public.recruitment_rejection_claim(
  p_actor uuid, p_org uuid, p_application uuid, p_job uuid, p_name text, p_email text, p_title text
) returns uuid
language plpgsql
set search_path = ''
as $$
declare v_attempt uuid;
begin
  perform 1 from public.profiles p
    where p.id = p_actor and p.organization_id = p_org and p.active and p.role = 'admin'
    for share;
  if not found then return null; end if;

  -- Re-check the preview snapshot and the decision while reserving the send.
  perform 1 from public.job_applications a
    join public.job_openings j on j.id = a.job_opening_id and j.organization_id = a.organization_id
    where a.id = p_application and a.organization_id = p_org and a.stage = 'Rejected' and j.id = p_job
      and a.full_name = p_name and a.email::text = p_email and j.title = p_title
    for update of a for share of j;
  if not found then return null; end if;

  insert into public.recruitment_rejection_emails as d (application_id, organization_id, requested_by)
    values (p_application, p_org, p_actor)
    on conflict (application_id) do update
      set status = 'pending', requested_by = excluded.requested_by,
          requested_at = excluded.requested_at, attempt_id = excluded.attempt_id
      where d.status = 'failed' and d.organization_id = excluded.organization_id
    returning attempt_id into v_attempt;
  return v_attempt;
end;
$$;

revoke all on function public.recruitment_rejection_claim(uuid, uuid, uuid, uuid, text, text, text) from public, anon, authenticated;
grant execute on function public.recruitment_rejection_claim(uuid, uuid, uuid, uuid, text, text, text) to service_role;
