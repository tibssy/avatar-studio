-- Add LAM 80k (LAM-20K upsampled to 79,936 splats) to portrait-creation job modes.
-- Run after 0008_avatar_job_uika_mode.sql.

alter table public.avatar_jobs
  drop constraint if exists avatar_jobs_mode_check;

alter table public.avatar_jobs
  add constraint avatar_jobs_mode_check
  check (mode in ('hybrid-80k', 'lam-20k', 'lam-80k', 'omg-20k', 'omg-80k', 'uika-82k'));
