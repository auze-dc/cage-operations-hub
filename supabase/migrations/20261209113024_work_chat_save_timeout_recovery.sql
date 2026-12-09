-- Work Chat incident: remove repeated scans of chat history from synchronous saves.
-- Trigger attachments, role checks, output order and notification deduplication stay unchanged.
CREATE OR REPLACE FUNCTION public.preserve_message_read_state()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare prior_by_id jsonb; canonical jsonb;
begin
 if new.data->'messages' is not distinct from old.data->'messages' then return new;end if;
 if jsonb_typeof(new.data->'messages') is distinct from 'array' then return new;end if;
 prior_by_id=(select coalesce(jsonb_object_agg(x->>'id',x order by ord desc) filter(where x->>'id' is not null),'{}'::jsonb) from jsonb_array_elements(coalesce(old.data->'messages','[]')) with ordinality t(x,ord));
 select coalesce(jsonb_agg(case when (p.prior-'unread')=(t.msg-'unread') then p.prior else t.msg end order by t.ord),'[]'::jsonb) into canonical
 from jsonb_array_elements(new.data->'messages') with ordinality t(msg,ord)
 cross join lateral (select prior_by_id->(t.msg->>'id') as prior) p;
 new.data=jsonb_set(new.data,'{messages}',canonical);return new;
end $function$;

CREATE OR REPLACE FUNCTION public.collaboration_validate_workspace()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare k text;r jsonb;prior jsonb;mid text;
begin
 if auth.uid() is null then return new;end if;mid:=staff_member_id(auth.uid());
 foreach k in array array['projects','requests','deals','tasks','commercialRecords'] loop
  if new.data->k is not distinct from old.data->k then continue;end if;
  for r in select * from jsonb_array_elements(coalesce(new.data->k,'[]')) loop
   select x into prior from jsonb_array_elements(coalesce(old.data->k,'[]')) x where x->>'id'=r->>'id';
   if r is not distinct from prior then continue;end if;
   if r->'team' is distinct from prior->'team' and r?'team' then
    perform collaboration_validate_members(r->'team',new.organization_id);
    if prior is not null and not is_admin() and mid is distinct from prior->>'owner' and mid is distinct from prior->>'createdBy' then raise exception 'Only the owner or creator can manage record members';end if;
   end if;
   if prior is null and r?'createdBy' and r->>'createdBy' is distinct from mid then raise exception 'Record creator is invalid';end if;
   if prior?'createdBy' and prior->>'createdBy' is distinct from r->>'createdBy' then raise exception 'Record creator cannot be changed';end if;
  end loop;
 end loop;
 if new.data->'messages' is distinct from old.data->'messages' then
 for r in select t.x from jsonb_array_elements(coalesce(new.data->'messages','[]')) with ordinality t(x,ord)
   where not exists(select 1 from jsonb_array_elements(coalesce(old.data->'messages','[]')) p(x) where p.x->>'id'=t.x->>'id') and coalesce(t.x->>'replyTo','')<>''
   order by t.ord loop
  select x into prior from jsonb_array_elements(coalesce(new.data->'messages','[]')) x where x->>'id'=r->>'replyTo';
  if prior is null or prior->>'id'=r->>'id' or collaboration_thread(coalesce(prior->>'thread','project:'||(prior->>'project')),new.data) is distinct from collaboration_thread(r->>'thread',new.data) or not record_visible('messages',prior,new.data) then raise exception 'Reply must reference a visible message in this conversation';end if;
 end loop;
 end if;
 return new;
end $function$;

CREATE OR REPLACE FUNCTION public.expand_chat_all_mentions()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare msg jsonb;req jsonb;proj jsonb;entity jsonb;grp jsonb;ids jsonb;mentions jsonb;person record;mid text;thread text;
begin
 if new.data->'messages' is not distinct from old.data->'messages' then return new;end if;
 for msg in select t.x from jsonb_array_elements(coalesce(new.data->'messages','[]')) with ordinality t(x,ord)
   where not exists(select 1 from jsonb_array_elements(coalesce(old.data->'messages','[]')) p(x) where p.x->>'id'=t.x->>'id') and coalesce(t.x->>'text','') ~* '(^|[[:space:]])@all([[:space:][:punct:]]|$)'
   order by t.ord loop
   thread=msg->>'thread';ids='[]';req=null;proj=null;entity=null;grp=null;
   select x into grp from jsonb_array_elements(coalesce(new.data->'chatGroups','[]')) x where x->>'id'=thread;
   if grp is not null then ids=grp->'members';
   elsif thread='team:general-enquiries' then select coalesce(jsonb_agg(staff_member_id(id)),'[]') into ids from profiles where organization_id=new.organization_id and active;
   else
     select x into req from jsonb_array_elements(coalesce(new.data->'requests','[]')) x where x->>'id'=thread;
     if req is not null then select x into proj from jsonb_array_elements(coalesce(new.data->'projects','[]')) x where x->>'id'=req->>'project' or x->>'request'=req->>'id' limit 1;entity=req;
     elsif thread like 'project:%' then select x into proj from jsonb_array_elements(coalesce(new.data->'projects','[]')) x where x->>'id'=substring(thread from 9);entity=proj;
     elsif thread like 'deal:%' then select x into entity from jsonb_array_elements(coalesce(new.data->'deals','[]')) x where x->>'id'=substring(thread from 6);select x into proj from jsonb_array_elements(coalesce(new.data->'projects','[]')) x where x->>'id'=entity->>'project';
     elsif thread like 'commercial:%' then select x into entity from jsonb_array_elements(coalesce(new.data->'commercialRecords','[]')) x where x->>'id'=substring(thread from 12);end if;
     if jsonb_array_length(coalesce(proj->'team','[]'))>0 then ids=proj->'team';else ids=jsonb_build_array(entity->>'owner');end if;
   end if;
   mentions=coalesce(msg->'mentions','[]');
   for person in select * from profiles where organization_id=new.organization_id and active and id is distinct from new.updated_by loop
     mid=staff_member_id(person.id);
     if (ids ? mid or ids ? person.id::text) and record_visible('messages',msg,new.data,person.id) and not exists(select 1 from module_access where user_id=person.id and module='chat' and access='none') and person.id::text is distinct from msg->>'sender' and mid is distinct from msg->>'sender' then if not mentions ? mid then mentions=mentions||jsonb_build_array(mid);end if;end if;
   end loop;
   msg=jsonb_set(msg,'{mentions}',mentions);new.data=jsonb_set(new.data,'{messages}',(select jsonb_agg(case when x->>'id'=msg->>'id' then msg else x end) from jsonb_array_elements(new.data->'messages') x));
 end loop;
 return new;
end $function$;

CREATE OR REPLACE FUNCTION public.notify_relevant_work()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare item jsonb;previous jsonb;person record;mid text;grp jsonb;is_member boolean;mentioned boolean;
begin
 if new.data->'messages' is distinct from old.data->'messages' then
 for item in select t.x from jsonb_array_elements(coalesce(new.data->'messages','[]')) with ordinality t(x,ord)
   where not exists(select 1 from jsonb_array_elements(coalesce(old.data->'messages','[]')) p(x) where p.x->>'id'=t.x->>'id')
   order by t.ord loop
   select x into grp from jsonb_array_elements(coalesce(new.data->'chatGroups','[]')) x where x->>'id'=item->>'thread';
   for person in select * from profiles where organization_id=new.organization_id and active and id is distinct from new.updated_by loop
     mid=staff_member_id(person.id);mentioned=coalesce(item->'mentions','[]') ? mid or coalesce(item->'mentions','[]') ? person.id::text;is_member=grp is not null and (coalesce(grp->'members','[]') ? mid or coalesce(grp->'members','[]') ? person.id::text);
     if (mentioned or is_member) and mid is distinct from item->>'sender' and person.id::text is distinct from item->>'sender' and record_visible('messages',item,new.data,person.id) and not exists(select 1 from module_access where user_id=person.id and module='chat' and access='none') then
       insert into personal_notifications(user_id,title,body,target_view,target_id,event_key) values(person.id,case when mentioned then 'You were mentioned' when grp->>'type'='direct' then 'New direct message' else 'New message in '||coalesce(grp->>'name','your group') end,split_part(person.full_name,' ',1)||', '||left(coalesce(item->>'text','A colleague sent you a message.'),240),'chat',item->>'thread',case when mentioned then 'mention:' else 'chat:' end||(item->>'id')||':'||person.id) on conflict do nothing;
     end if;
   end loop;
 end loop;
 end if;
 for item in select * from jsonb_array_elements(coalesce(new.data->'tasks','[]')) where new.data->'tasks' is distinct from old.data->'tasks' loop
   select x into previous from jsonb_array_elements(coalesce(old.data->'tasks','[]')) x where x->>'id'=item->>'id';
   if previous->>'owner' is not distinct from item->>'owner' then continue;end if;
   for person in select * from profiles where organization_id=new.organization_id and active and id is distinct from new.updated_by loop
     mid=staff_member_id(person.id);if item->>'owner'=mid then insert into personal_notifications(user_id,title,body,target_view,target_id) values(person.id,'Task assigned to you',split_part(person.full_name,' ',1)||', '||coalesce(item->>'title','you have a new task'),'tasks',item->>'id');end if;
   end loop;
 end loop;
 return new;
end $function$;

CREATE OR REPLACE FUNCTION public.validate_private_staff_chat()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare grp jsonb;prior jsonb;msg jsonb;old_msg jsonb;mid text;role_name text;member text;member_count int;sorted_members text[];old_by_id jsonb;new_by_id jsonb;
begin
 if new.data->'messages' is not distinct from old.data->'messages' and new.data->'chatGroups' is not distinct from old.data->'chatGroups' then return new;end if;
 if auth.uid() is null then return new;end if;
 mid=staff_member_id(auth.uid());select role into role_name from profiles where id=auth.uid() and active;
 for grp in select * from jsonb_array_elements(coalesce(new.data->'chatGroups','[]')) loop
   select x into prior from jsonb_array_elements(coalesce(old.data->'chatGroups','[]')) x where x->>'id'=grp->>'id';
   if prior is not distinct from grp then continue;end if;
   if grp->>'type' not in ('direct','group') or jsonb_typeof(grp->'members')<>'array' then raise exception 'Invalid private conversation';end if;
   select count(distinct value),array_agg(distinct value order by value) into member_count,sorted_members from jsonb_array_elements_text(grp->'members');
   if member_count<2 or not (coalesce(grp->'members','[]') ? mid) then raise exception 'A conversation needs at least two members including you';end if;
   for member in select distinct value from jsonb_array_elements_text(grp->'members') loop
     if not exists(select 1 from profiles where organization_id=new.organization_id and active and staff_member_id(id)=member) then raise exception 'A selected chat member is not an active CAGE staff account';end if;
   end loop;
   if grp->>'type'='direct' and (member_count<>2 or grp->>'id' is distinct from 'direct:'||sorted_members[1]||':'||sorted_members[2]) then raise exception 'Invalid direct conversation';end if;
   if grp->>'type'='group' and (coalesce(trim(grp->>'name'),'')='' or grp->>'id' not like 'group:%') then raise exception 'A staff group needs a name';end if;
   if prior is null then
     if grp->>'createdBy' is distinct from mid then raise exception 'Conversation creator is invalid';end if;
   else
     if grp->>'createdBy' is distinct from prior->>'createdBy' or grp->>'type' is distinct from prior->>'type' then raise exception 'Conversation ownership cannot be changed';end if;
     if prior->>'type'='direct' and grp is distinct from prior then raise exception 'Direct conversation membership cannot be changed';end if;
     if prior->>'type'='group' and mid is distinct from prior->>'createdBy' and role_name<>'admin' then raise exception 'Only the group creator can change its membership';end if;
   end if;
 end loop;
 for grp in select * from jsonb_array_elements(coalesce(old.data->'chatGroups','[]')) loop
   if not exists(select 1 from jsonb_array_elements(coalesce(new.data->'chatGroups','[]')) x where x->>'id'=grp->>'id') and mid is distinct from grp->>'createdBy' then raise exception 'Only the group creator can delete a conversation';end if;
 end loop;
 old_by_id=(select coalesce(jsonb_object_agg(x->>'id',x order by ord desc) filter(where x->>'id' is not null),'{}'::jsonb) from jsonb_array_elements(coalesce(old.data->'messages','[]')) with ordinality t(x,ord));
 new_by_id=(select coalesce(jsonb_object_agg(x->>'id',x order by ord desc) filter(where x->>'id' is not null),'{}'::jsonb) from jsonb_array_elements(coalesce(new.data->'messages','[]')) with ordinality t(x,ord));
 for msg in select * from jsonb_array_elements(coalesce(new.data->'messages','[]')) loop
   old_msg:=old_by_id->(msg->>'id');
   if not exists(select 1 from jsonb_array_elements(coalesce(new.data->'chatGroups','[]')) g where g->>'id'=msg->>'thread') then continue;end if;
   if old_msg is null then
     if msg->>'sender' is distinct from mid or not exists(select 1 from jsonb_array_elements(new.data->'chatGroups') g where g->>'id'=msg->>'thread' and coalesce(g->'members','[]') ? mid) then raise exception 'You cannot send to this private conversation';end if;
   elsif msg is distinct from old_msg then raise exception 'Private chat messages cannot be altered';end if;
 end loop;
 for old_msg in select * from jsonb_array_elements(coalesce(old.data->'messages','[]')) loop
   if exists(select 1 from jsonb_array_elements(coalesce(old.data->'chatGroups','[]')) g where g->>'id'=old_msg->>'thread') and not coalesce(new_by_id ? (old_msg->>'id'),false) then if not exists(select 1 from public.record_deletion_log d where d.organization_id=new.organization_id and d.actor_id=auth.uid() and d.kind='messages' and d.record_id=old_msg->>'id' and old_msg->>'sender'=mid) then raise exception 'Only your own messages can be deleted through Manage records';end if;end if;
 end loop;
 return new;
end $function$;

CREATE OR REPLACE FUNCTION public.capture_chat_receipts()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare m jsonb;grp jsonb;req jsonb;proj jsonb;entity jsonb;ids jsonb;thread text;person record;sender uuid;mid text;begin
 if new.data->'messages' is not distinct from old.data->'messages' then return new;end if;
 for m in select t.x from jsonb_array_elements(coalesce(new.data->'messages','[]')) with ordinality t(x,ord)
   where not exists(select 1 from jsonb_array_elements(coalesce(old.data->'messages','[]')) p(x) where p.x->>'id'=t.x->>'id') and (t.x->>'type') is distinct from 'System'
   order by t.ord loop
 thread:=m->>'thread';ids:='[]';grp:=null;req:=null;proj:=null;entity:=null;
 select id into sender from profiles where organization_id=new.organization_id and (id::text=m->>'sender' or staff_member_id(id)=m->>'sender') limit 1;
 if sender is null then continue;end if;
 select x into grp from jsonb_array_elements(coalesce(new.data->'chatGroups','[]')) x where x->>'id'=thread;
 if grp is not null then ids:=grp->'members';
 elsif thread='team:general-enquiries' then select coalesce(jsonb_agg(staff_member_id(id)),'[]') into ids from profiles where organization_id=new.organization_id and active;
 else
 select x into req from jsonb_array_elements(coalesce(new.data->'requests','[]')) x where x->>'id'=thread;
 if req is not null then select x into proj from jsonb_array_elements(coalesce(new.data->'projects','[]')) x where x->>'id'=req->>'project' or x->>'request'=req->>'id' limit 1;entity:=req;
 elsif thread like 'project:%' then select x into proj from jsonb_array_elements(coalesce(new.data->'projects','[]')) x where x->>'id'=substring(thread from 9);entity:=proj;
 elsif thread like 'deal:%' then select x into entity from jsonb_array_elements(coalesce(new.data->'deals','[]')) x where x->>'id'=substring(thread from 6);select x into proj from jsonb_array_elements(coalesce(new.data->'projects','[]')) x where x->>'id'=entity->>'project';
 elsif thread like 'commercial:%' then select x into entity from jsonb_array_elements(coalesce(new.data->'commercialRecords','[]')) x where x->>'id'=substring(thread from 12);end if;
 if jsonb_array_length(coalesce(proj->'team','[]'))>0 then ids:=proj->'team';else ids:=jsonb_build_array(entity->>'owner');end if;
 end if;
 for person in select * from profiles where organization_id=new.organization_id and active and id<>sender loop
 mid:=staff_member_id(person.id);
 if (ids ? mid or ids ? person.id::text) and record_visible('messages',m,new.data,person.id) and not exists(select 1 from module_access where user_id=person.id and module='chat' and access='none') then
 insert into chat_receipts(organization_id,message_id,thread_id,sender_id,recipient_id,recipient_name) values(new.organization_id,m->>'id',thread,sender,person.id,person.full_name) on conflict do nothing;
 -- Reuse existing notifications for private chats/mentions; add ordinary work-group messages.
 if not exists(select 1 from personal_notifications where user_id=person.id and event_key in ('mention:'||(m->>'id')||':'||person.id,'chat:'||(m->>'id')||':'||person.id)) then
 insert into personal_notifications(user_id,title,body,target_view,target_id,event_key) values(person.id,'New chat message',left(coalesce(m->>'text','Shared a file'),240),'chat',thread,'chat:'||(m->>'id')||':'||person.id) on conflict do nothing;
 end if;
 end if;
 end loop;
 end loop;return new;end $function$;
