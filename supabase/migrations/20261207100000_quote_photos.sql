-- A quote's page shows the photos on it (its Photos card), as a job's and a client's do: Tavo, the
-- AI chat, puts a photo the person attached in the chat onto a quote, job, client, property, request
-- or visit (apps/api/src/assistant-tools/chatFiles.ts), as the person and where they may file one.
--
--   record_photos   p_quote: a quote's own photos. The same rows, read the same way, as the person asking.
--
-- supabase/tests/quote_photos_test.sql covers it.

-- 20261113001010_marked_up_photos.sql, and a quote's own photos by p_quote.
drop function public.record_photos(uuid, uuid, uuid);
create function public.record_photos(p_company uuid, p_job uuid default null, p_client uuid default null, p_quote uuid default null)
returns table (
  id uuid, path text, file_name text, content_type text, created_at timestamptz, created_by uuid, shareable boolean, shareable_at timestamptz,
  owner_type text, job_id uuid, job_number bigint, job_title text, visit_id uuid, visit_on date, can_share boolean, cant_share text,
  marked_path text
)
language sql stable security invoker set search_path = '' as $$
  with found as (
    select a.* from public.attachments a
     where a.company_id = p_company and lower(coalesce(a.content_type, '')) like 'image/%'
       and (
         (p_job is not null and (
           (a.owner_type = 'job' and a.owner_id = p_job)
           or (a.owner_type = 'visit' and a.owner_id in (select v.id from public.visits v where v.company_id = p_company and v.job_id = p_job))
           or (a.owner_type = 'quote' and a.owner_id in (select j.quote_id from public.jobs j where j.company_id = p_company and j.id = p_job and j.quote_id is not null))))
         or (p_client is not null and p_job is null and private.attachment_client(p_company, a.owner_type, a.owner_id) = p_client)
         or (p_quote is not null and p_job is null and p_client is null and a.owner_type = 'quote' and a.owner_id = p_quote)
       )
  )
  select f.id, f.path, f.file_name, f.content_type, f.created_at, f.created_by, f.shareable, f.shareable_at, f.owner_type,
         j.id, j.number, j.title, case when f.owner_type = 'visit' then f.owner_id end, v.scheduled_on,
         x.problem is null, x.problem, f.marked_path
    from found f
    left join public.visits v on f.owner_type = 'visit' and v.id = f.owner_id
    left join public.jobs j on j.id = private.attachment_job(p_company, f.owner_type, f.owner_id)
    cross join lateral (select private.photo_share_problem(p_company, f.owner_type, f.owner_id, f.content_type) as problem) x
   order by v.scheduled_on desc nulls last, f.created_at desc, f.id desc
   limit 500
$$;
revoke execute on function public.record_photos(uuid, uuid, uuid, uuid) from public, anon;
grant execute on function public.record_photos(uuid, uuid, uuid, uuid) to authenticated, service_role;

notify pgrst, 'reload schema';
