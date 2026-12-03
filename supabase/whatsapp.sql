-- WhatsApp notifications for tools.fortgreen.co.uk (FORT GREEN PROJECT1).
-- Applied as migration "whatsapp_notifications". Safe to run again.
--
-- Every n8n notification workflow calls public.wa_notify() after building its email.
-- It looks each email address up in hub_profiles, and anyone with a mobile who ticked
-- "Send me notifications on WhatsApp" gets a short WhatsApp copy with a link.
-- Emails to tools@ / info@ (Fort Green alerts) go to the admins' mobiles instead.
-- Starts in DRY RUN: everything is logged in wa_private.log and nothing is sent.
-- Switching on: see WHATSAPP.md in this repo.

create schema if not exists wa_private;
revoke all on schema wa_private from public, anon, authenticated;

-- ---------- profiles: mobile + WhatsApp consent ----------

-- UK and international numbers to +447700900123 form; null if it isn't a usable number.
create or replace function public.wa_e164(p text) returns text
language sql immutable set search_path = '' as $$
  select case
    when d ~ '^\+[1-9][0-9]{7,14}$'   then d
    when d ~ '^00[1-9][0-9]{7,14}$'   then '+' || substr(d, 3)
    when d ~ '^0[1-9][0-9]{8,9}$'     then '+44' || substr(d, 2)
    when d ~ '^44[1-9][0-9]{8,9}$'    then '+' || d
    else null end
  from (select regexp_replace(regexp_replace(coalesce(p, ''), '[\s\-\(\)\.]', '', 'g'), '^(\+|00)?440', '+44') d) x
$$;

alter table public.hub_profiles
  add column if not exists whatsapp_ok    boolean not null default false,
  add column if not exists whatsapp_ok_at timestamptz;

-- Fort Green staff now fill in the profile too (mobile is required for everyone).
alter table public.hub_profiles drop constraint if exists hub_profiles_role_check;
alter table public.hub_profiles add constraint hub_profiles_role_check check (role = any (array[
  'Venue manager or owner', 'Promoter', 'Event organiser', 'Production or crew',
  'Council or Safety Advisory Group', 'Security company', 'Other', 'Fort Green staff']));

create or replace function hub_private.profile_phone() returns trigger
language plpgsql set search_path = '' as $$
begin
  if coalesce(new.phone, '') <> '' then
    new.phone := coalesce(public.wa_e164(new.phone), new.phone);
  end if;
  if new.whatsapp_ok and (tg_op = 'INSERT' or not old.whatsapp_ok) then new.whatsapp_ok_at := now(); end if;
  if not new.whatsapp_ok then new.whatsapp_ok_at := null; end if;
  return new;
end $$;
drop trigger if exists hub_profiles_phone on public.hub_profiles;
create trigger hub_profiles_phone before insert or update on public.hub_profiles
  for each row execute function hub_private.profile_phone();

-- ---------- settings and log ----------

create table if not exists wa_private.settings (
  id              boolean primary key default true check (id),
  enabled         boolean not null default true,   -- false = do nothing at all
  dry_run         boolean not null default true,   -- true = log only, don't send
  phone_number_id text,                            -- Meta > WhatsApp > API setup
  api_version     text not null default 'v21.0',
  language        text not null default 'en_GB',
  test_numbers    text[]                           -- if set, only these mobiles get messages
);
insert into wa_private.settings default values on conflict do nothing;

create table if not exists wa_private.log (
  id          bigint generated always as identity primary key,
  created_at  timestamptz not null default now(),
  source      text,
  to_email    text,
  to_mobile   text,
  template    text,
  params      text[],
  dry_run     boolean,
  skipped     text,        -- why nothing was sent (no number, not opted in, test filter…)
  request_id  bigint,
  status_code integer,
  error       text
);
create index if not exists wa_log_created on wa_private.log (created_at desc);

-- Text Meta accepts in a template variable: one line, no runs of spaces, clipped.
create or replace function wa_private.clean(p text, n integer default 180) returns text
language sql immutable set search_path = '' as $$
  select left(coalesce(nullif(btrim(regexp_replace(regexp_replace(coalesce(p, ''), '<[^>]*>', '', 'g'), '\s+', ' ', 'g')), ''), '-'), n)
$$;

create or replace function wa_private.send(p_source text, p_email text, p_mobile text, p_template text, p_params text[])
returns void language plpgsql security definer set search_path = '' as $$
declare cfg wa_private.settings; tok text; req bigint; why text; dry boolean;
begin
  select * into cfg from wa_private.settings;
  if not cfg.enabled then return; end if;
  dry := cfg.dry_run;
  if cfg.test_numbers is not null and not (p_mobile = any(cfg.test_numbers)) then why := 'not a test number'; end if;
  -- Same message to the same mobile in the last 10 minutes: skip (n8n retries, double clicks).
  if why is null and exists (select 1 from wa_private.log l where l.to_mobile = p_mobile and l.template = p_template
        and l.params = p_params and l.skipped is null and l.created_at > now() - interval '10 minutes') then
    why := 'duplicate';
  end if;
  if why is null and not dry then
    select decrypted_secret into tok from vault.decrypted_secrets where name = 'whatsapp_token';
    if tok is null or cfg.phone_number_id is null then
      dry := true; why := null;
      raise warning 'whatsapp: token or phone_number_id missing, logged as dry run';
    end if;
  end if;
  if why is null and not dry then
    select net.http_post(
      url := format('https://graph.facebook.com/%s/%s/messages', cfg.api_version, cfg.phone_number_id),
      headers := jsonb_build_object('Authorization', 'Bearer ' || tok, 'Content-Type', 'application/json'),
      body := jsonb_build_object('messaging_product', 'whatsapp', 'to', regexp_replace(p_mobile, '[^0-9]', '', 'g'),
        'type', 'template', 'template', jsonb_build_object('name', p_template,
          'language', jsonb_build_object('code', cfg.language),
          'components', jsonb_build_array(jsonb_build_object('type', 'body',
            'parameters', (select jsonb_agg(jsonb_build_object('type', 'text', 'text', x)) from unnest(p_params) x))))),
      timeout_milliseconds := 10000) into req;
  end if;
  insert into wa_private.log(source, to_email, to_mobile, template, params, dry_run, skipped, request_id)
  values (p_source, p_email, p_mobile, p_template, p_params, dry, why, req);
end $$;

-- ---------- the one entry point n8n calls ----------
-- POST https://nphmjcqasumkmjfnkmxo.supabase.co/rest/v1/rpc/wa_notify
--   { p_secret, p_to: "a@x.com, tools@fortgreen.co.uk", p_subject, p_link, p_source,
--     p_phones: ["+447…"] (optional: people who aren't tools users, e.g. roster artists), p_name }
create or replace function public.wa_notify(p_secret text, p_to text, p_subject text, p_link text default null,
  p_source text default null, p_phones text[] default null, p_name text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare e text; p record; n integer := 0; subj text; link text; src text; done text[] := '{}'; m text;
begin
  if p_secret is null or length(p_secret) < 16 or not exists (
       select 1 from vault.decrypted_secrets where name = 'wa_n8n_secret' and decrypted_secret = p_secret) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  subj := wa_private.clean(p_subject, 160);
  link := coalesce(nullif(substring(coalesce(p_link, '') from '^https://[a-z0-9.-]*fortgreen\.co\.uk[^\s<>"'']*'), ''), 'https://tools.fortgreen.co.uk/');
  src  := left(coalesce(p_source, 'n8n'), 60);

  -- Pick up Meta's replies to earlier sends.
  update wa_private.log l set status_code = h.status_code,
         error = case when h.status_code >= 300 or h.error_msg is not null then coalesce(h.error_msg, left(h.content::text, 500)) end
    from net._http_response h where l.request_id = h.id and l.status_code is null;

  foreach e in array (select coalesce(array_agg(distinct lower(btrim(x))), '{}') from regexp_split_to_table(coalesce(p_to, ''), '[,;\s]+') x where x like '%@%') loop
    if e in ('tools@fortgreen.co.uk', 'info@fortgreen.co.uk', 'accounts@fortgreen.co.uk', 'access@fortgreen.co.uk') then
      -- Fort Green alert: every admin with a WhatsApp number.
      for p in select h.email, h.phone from public.hub_admins a join public.hub_profiles h on lower(h.email) = lower(a.email)
                where h.whatsapp_ok and public.wa_e164(h.phone) is not null loop
        if not (p.phone = any(done)) then
          perform wa_private.send(src, p.email, p.phone, 'fg_team_alert', array[subj, link]);
          done := done || p.phone; n := n + 1;
        end if;
      end loop;
    else
      select h.full_name, h.phone, h.whatsapp_ok into p from public.hub_profiles h where lower(h.email) = e limit 1;
      if not found or public.wa_e164(p.phone) is null then
        insert into wa_private.log(source, to_email, skipped) values (src, e, 'no mobile on file');
      elsif not p.whatsapp_ok then
        insert into wa_private.log(source, to_email, to_mobile, skipped) values (src, e, p.phone, 'not opted in to WhatsApp');
      elsif not (p.phone = any(done)) then
        perform wa_private.send(src, e, p.phone, 'fg_update', array[wa_private.clean(split_part(p.full_name, ' ', 1), 40), subj, link]);
        done := done || p.phone; n := n + 1;
      end if;
    end if;
  end loop;

  foreach m in array coalesce(p_phones, '{}') loop
    m := public.wa_e164(m);
    if m is not null and not (m = any(done)) then
      perform wa_private.send(src, null, m, 'fg_update', array[wa_private.clean(coalesce(nullif(split_part(p_name, ' ', 1), ''), 'there'), 40), subj, link]);
      done := done || m; n := n + 1;
    end if;
  end loop;
  return jsonb_build_object('queued', n);
end $$;

revoke execute on function public.wa_notify(text, text, text, text, text, text[], text) from public;
grant  execute on function public.wa_notify(text, text, text, text, text, text[], text) to anon, authenticated;
revoke execute on function wa_private.send(text, text, text, text, text[]) from public, anon, authenticated;

-- Secret n8n sends as p_secret (created once).
select vault.create_secret(encode(extensions.gen_random_bytes(24), 'hex'), 'wa_n8n_secret')
 where not exists (select 1 from vault.secrets where name = 'wa_n8n_secret');

-- Keep the log to 180 days.
select cron.unschedule('wa-log-purge') where exists (select 1 from cron.job where jobname = 'wa-log-purge');
select cron.schedule('wa-log-purge', '20 3 * * *', $c$delete from wa_private.log where created_at < now() - interval '180 days'$c$);

-- People save their own WhatsApp opt-in from the profile form ("About you" / "Mobile & WhatsApp").
-- whatsapp_ok_at is set by the profile_phone trigger, so only the tick box itself is writable.
-- Applied as migration "hub_profiles_whatsapp_ok_grant".
grant insert (whatsapp_ok), update (whatsapp_ok) on public.hub_profiles to authenticated;
