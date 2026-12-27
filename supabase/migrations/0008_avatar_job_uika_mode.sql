-- Add UIKA 82k to the portrait-creation job modes.
-- Run after 0007_avatar_job_modes.sql (safe to run even if 0007 was edited before applying).

alter table public.avatar_jobs
  drop constraint if exists avatar_jobs_mode_check;

alter table public.avatar_jobs
  add constraint avatar_jobs_mode_check
  check (mode in ('hybrid-80k', 'lam-20k', 'omg-20k', 'omg-80k', 'uika-82k'));
