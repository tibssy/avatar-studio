-- Per-avatar default background and lighting presets.
-- Run after 0001_avatars.sql (or `supabase db push`).

alter table public.avatars
  add column if not exists background jsonb not null default '{"mode":"studio"}'::jsonb,
  add column if not exists lighting jsonb not null default '{"color":"#fff4e6","intensity":0.28,"brightness":1.0,"x":32,"y":22,"z":68}'::jsonb;

-- Keep existing rows on the lab defaults (add column defaults already populate,
-- but make the migration idempotent if columns existed with NULLs).
update public.avatars
set background = '{"mode":"studio"}'::jsonb
where background is null;

update public.avatars
set lighting = '{"color":"#fff4e6","intensity":0.28,"brightness":1.0,"x":32,"y":22,"z":68}'::jsonb
where lighting is null;

-- Public manifest now includes per-avatar appearance presets:
-- { "default": "<id>", "avatars": [{ id, label, subtitle, url, background, lighting }, ...] }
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
            'lighting', lighting
          )
          order by sort_order, id
        )
        from public.avatars
        where published
      ),
      '[]'::jsonb
    )
  );
$$;

revoke all on function public.get_avatar_manifest() from public;
grant execute on function public.get_avatar_manifest() to anon, authenticated;
