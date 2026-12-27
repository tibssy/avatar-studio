-- Add reduced-morph variants for LAM 20k, LAM 80k and UIKA 82k portrait-creation jobs.
-- Run after 0009_avatar_job_lam80k_mode.sql.

alter table public.avatar_jobs
  drop constraint if exists avatar_jobs_mode_check;

alter table public.avatar_jobs
  add constraint avatar_jobs_mode_check
  check (mode in (
    'hybrid-80k',
    'lam-20k',
    'lam-20k-reduced',
    'lam-80k',
    'lam-80k-reduced',
    'omg-20k',
    'omg-80k',
    'uika-82k',
    'uika-82k-reduced'
  ));
