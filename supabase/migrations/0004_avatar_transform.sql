-- Per-avatar scene transform (position, size, orientation) set in Studio.
-- Run after 0001_avatars.sql, 0002_avatar_appearance.sql and
-- 0003_avatar_favorites_backgrounds_thumbnails.sql.

alter table public.avatars
  add column if not exists transform jsonb not null default
  '{"position":{"x":0,"y":0,"z":0},"scale":1,"orientation":{"yaw":0,"pitch":0,"roll":0}}'::jsonb;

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
            'thumbnail_url', thumbnail_url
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
