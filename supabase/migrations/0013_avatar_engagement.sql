-- Avatar engagement: per-browser likes and visitor counters.
--
-- Likes and views are keyed by an anonymous browser UUID generated in the
-- client and stored in localStorage. No IP, email or account is stored.
-- Public clients write only through these security-definer RPCs; direct table
-- access is revoked. Admin cards read the denormalized counters on avatars.
--
-- Run after 0012_private_avatar_links.sql.

create table if not exists public.avatar_likes (
  avatar_id text not null references public.avatars(id) on delete cascade,
  voter_id uuid not null,
  created_at timestamptz not null default now(),
  primary key (avatar_id, voter_id)
);

create table if not exists public.avatar_views (
  avatar_id text not null references public.avatars(id) on delete cascade,
  visitor_id uuid not null,
  views integer not null default 1 check (views > 0),
  first_seen timestamptz not null default now(),
  last_seen timestamptz not null default now(),
  primary key (avatar_id, visitor_id)
);

alter table public.avatars
  add column if not exists like_count integer not null default 0,
  add column if not exists visitor_count integer not null default 0,
  add column if not exists view_count bigint not null default 0;

-- Backfill the denormalized counters if the migration is re-run.
update public.avatars a
set like_count = coalesce(
      (select count(*)::integer from public.avatar_likes l where l.avatar_id = a.id),
      0
    ),
    visitor_count = coalesce(
      (select count(*)::integer from public.avatar_views v where v.avatar_id = a.id),
      0
    ),
    view_count = coalesce(
      (select sum(v.views)::bigint from public.avatar_views v where v.avatar_id = a.id),
      0
    );

alter table public.avatar_likes enable row level security;
alter table public.avatar_views enable row level security;
revoke all on table public.avatar_likes from public, anon, authenticated;
revoke all on table public.avatar_views from public, anon, authenticated;

-- Toggle a like for a published avatar and return the new total.
create or replace function public.toggle_avatar_like(p_avatar_id text, p_voter_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_liked boolean;
  v_likes integer;
begin
  if p_avatar_id is null or p_voter_id is null then
    raise exception 'avatar_id and voter_id are required';
  end if;
  if not exists (
    select 1 from public.avatars where id = p_avatar_id and published
  ) then
    raise exception 'avatar not found or not published';
  end if;

  delete from public.avatar_likes
  where avatar_id = p_avatar_id and voter_id = p_voter_id;

  if found then
    v_liked := false;
  else
    insert into public.avatar_likes (avatar_id, voter_id)
    values (p_avatar_id, p_voter_id)
    on conflict (avatar_id, voter_id) do nothing;
    v_liked := true;
  end if;

  update public.avatars a
  set like_count = (
    select count(*)::integer from public.avatar_likes l where l.avatar_id = a.id
  )
  where a.id = p_avatar_id
  returning a.like_count into v_likes;

  return jsonb_build_object('liked', v_liked, 'likes', coalesce(v_likes, 0));
end;
$$;

revoke all on function public.toggle_avatar_like(text, uuid) from public;
grant execute on function public.toggle_avatar_like(text, uuid) to anon, authenticated;

-- IDs of published avatars already liked by this browser.
create or replace function public.get_avatar_likes(p_voter_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(
    jsonb_agg(l.avatar_id order by l.avatar_id),
    '[]'::jsonb
  )
  from public.avatar_likes l
  join public.avatars a on a.id = l.avatar_id and a.published
  where l.voter_id = p_voter_id;
$$;

revoke all on function public.get_avatar_likes(uuid) from public;
grant execute on function public.get_avatar_likes(uuid) to anon, authenticated;

-- Count one page view and one unique browser visitor per avatar. Published
-- avatars need no token; unlisted avatars require their current share token.
create or replace function public.record_avatar_view(
  p_avatar_id text,
  p_visitor_id uuid,
  p_share_token text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_visitor_count integer;
  v_view_count bigint;
begin
  if p_avatar_id is null or p_visitor_id is null then
    raise exception 'avatar_id and visitor_id are required';
  end if;
  if not exists (
    select 1
    from public.avatars a
    where a.id = p_avatar_id
      and (
        a.published
        or (
          coalesce(trim(p_share_token), '') <> ''
          and a.share_token = trim(p_share_token)
        )
      )
  ) then
    raise exception 'avatar not found';
  end if;

  insert into public.avatar_views as v (avatar_id, visitor_id)
  values (p_avatar_id, p_visitor_id)
  on conflict (avatar_id, visitor_id) do update
  set views = v.views + 1,
      last_seen = now();

  update public.avatars a
  set visitor_count = (
        select count(*)::integer
        from public.avatar_views v
        where v.avatar_id = a.id
      ),
      view_count = (
        select coalesce(sum(v.views), 0)::bigint
        from public.avatar_views v
        where v.avatar_id = a.id
      )
  where a.id = p_avatar_id
  returning a.visitor_count, a.view_count into v_visitor_count, v_view_count;

  return jsonb_build_object(
    'visitor_count', coalesce(v_visitor_count, 0),
    'view_count', coalesce(v_view_count, 0)
  );
end;
$$;

revoke all on function public.record_avatar_view(text, uuid, text) from public;
grant execute on function public.record_avatar_view(text, uuid, text) to anon, authenticated;

-- Public manifest includes engagement counters for the lab HUD and cards.
create or replace function public.get_avatar_manifest()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'default', coalesce(
      (select id from public.avatars where published and is_default order by sort_order, id limit 1),
      (select id from public.avatars where published order by sort_order, id limit 1),
      ''
    ),
    'avatars', coalesce(
      (
        select jsonb_agg(
          jsonb_build_object(
            'id', id,
            'label', label,
            'subtitle', subtitle,
            'url', url,
            'background', background,
            'lighting', lighting,
            'transform', transform,
            'favorite', is_favorite,
            'thumbnail_url', thumbnail_url,
            'tts', jsonb_build_object('engine', tts_engine, 'voice', tts_voice),
            'likes', like_count,
            'visitors', visitor_count,
            'views', view_count
          )
          order by sort_order, id
        )
        from public.avatars
        where published
      ),
      '[]'::jsonb
    ),
    'pocketVoices', coalesce(
      (
        select jsonb_agg(
          jsonb_build_object('id', id, 'label', label, 'url', url)
          order by label, id
        )
        from public.pocket_voices
      ),
      '[]'::jsonb
    )
  );
$$;

revoke all on function public.get_avatar_manifest() from public;
grant execute on function public.get_avatar_manifest() to anon, authenticated;

-- Share manifests also carry counters (likes remain public-only in the UI).
create or replace function public.get_shared_avatar(share_token_input text)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'default', a.id,
    'avatars', jsonb_build_array(
      jsonb_build_object(
        'id', a.id,
        'label', a.label,
        'subtitle', a.subtitle,
        'url', coalesce(a.url, ''),
        'assetPath', a.storage_path,
        'backgroundPath', a.background_path,
        'thumbnailPath', a.thumbnail_path,
        'background', a.background,
        'lighting', a.lighting,
        'transform', a.transform,
        'favorite', a.is_favorite,
        'thumbnail_url', a.thumbnail_url,
        'tts', jsonb_build_object('engine', a.tts_engine, 'voice', a.tts_voice),
        'likes', a.like_count,
        'visitors', a.visitor_count,
        'views', a.view_count
      )
    ),
    'pocketVoices', coalesce(
      (
        select jsonb_agg(
          jsonb_build_object('id', id, 'label', label, 'url', url)
          order by label, id
        )
        from public.pocket_voices
      ),
      '[]'::jsonb
    )
  )
  from public.avatars a
  where a.share_token = nullif(trim(share_token_input), '')
    and not a.published
  limit 1;
$$;

revoke all on function public.get_shared_avatar(text) from public;
grant execute on function public.get_shared_avatar(text) to anon, authenticated;
