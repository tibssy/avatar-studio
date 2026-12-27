-- Expand avatar creation job modes with OMG-only 20k / 80k and UIKA 82k options.
-- Run after 0006_avatar_jobs.sql.

alter table public.avatar_jobs
  drop constraint if exists avatar_jobs_mode_check;

alter table public.avatar_jobs
  add constraint avatar_jobs_mode_check
  check (mode in ('hybrid-80k', 'lam-20k', 'omg-20k', 'omg-80k', 'uika-82k'));
