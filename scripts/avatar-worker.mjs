#!/usr/bin/env node
/**
 * Local avatar creation worker (Option A).
 *
 * Polls Supabase `public.avatar_jobs` for queued portrait jobs, downloads the
 * private source portrait, runs the local OMG/LAM Python pipeline, uploads the
 * result ZIP to the public `avatars` bucket (or the private `avatar-private`
 * bucket with a share token when the job is unpublished), upserts the avatar
 * row and marks the job done.
 *
 * Requires the local OMG/LAM research checkouts and a service-role key:
 *
 *   # .env.local (never prefix this with VITE_)
 *   SUPABASE_SERVICE_ROLE_KEY=your-service-role-secret
 *
 * Run:
 *   node scripts/avatar-worker.mjs           # keep polling every 3s
 *   node scripts/avatar-worker.mjs --once    # process one job and exit
 *
 * Optional:
 *   --interval <seconds>     polling interval (default 3)
 *   --work-dir <path>        temp job folder (default /tmp/opencode/avatar-worker)
 *   --python <path>          OMG/OMG-Avatar venv python (or OMG_PY env)
 *   --keep-work              keep downloaded portraits + payloads after a job
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { accessSync, constants } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '@supabase/supabase-js';
import JSZip from 'jszip';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function loadEnvFile(path, override = false) {
  if (!existsSync(path)) return;
  const text = readFileSync(path, 'utf8');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (!override && process.env[key] !== undefined) continue;
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

loadEnvFile(join(ROOT, '.env'));
loadEnvFile(join(ROOT, '.env.local'));
loadEnvFile(join(ROOT, '.env.worker.local'), true);

// Run with the pipeline Python (which has Pillow) before tracking. Transparent
// RGBA portraits can carry a different hidden RGB background; flattening onto
// white gives the tracker the intended cutout, and EXIF orientation is applied.
const FLATTEN_PORTRAIT_PY = `
import sys
from pathlib import Path
from PIL import Image, ImageOps

source_path, dest_path = map(Path, sys.argv[1:3])
with Image.open(source_path) as source:
    image = ImageOps.exif_transpose(source)
    has_alpha = image.mode in ('RGBA', 'LA', 'PA') or 'transparency' in image.info
    if has_alpha:
        rgba = image.convert('RGBA')
        background = Image.new('RGBA', rgba.size, (255, 255, 255, 255))
        image = Image.alpha_composite(background, rgba).convert('RGB')
    elif image.mode != 'RGB':
        image = image.convert('RGB')
    image.save(dest_path, format='PNG')
`;

const MODES = {
  'hybrid-80k': { label: 'Hybrid 80k', mode: 'hybrid', verts: '80k', morphs: null },
  'lam-20k': { label: 'LAM 20k', mode: 'lam', verts: '20k', morphs: 'all' },
  'lam-20k-reduced': { label: 'LAM 20k reduced', mode: 'lam', verts: '20k', morphs: 'app' },
  'lam-80k': { label: 'LAM 80k', mode: 'lam', verts: '80k', morphs: 'all' },
  'lam-80k-reduced': { label: 'LAM 80k reduced', mode: 'lam', verts: '80k', morphs: 'app' },
  'omg-80k': { label: 'OMG 80k', mode: 'omg', verts: '80k', morphs: null },
  'omg-20k': { label: 'OMG 20k', mode: 'omg', verts: '20k', morphs: null },
  'uika-82k': { label: 'UIKA 82k', mode: 'uika', verts: null, morphs: 'all' },
  'uika-82k-reduced': { label: 'UIKA 82k reduced', mode: 'uika', verts: null, morphs: 'app' },
};

function parseArgs(argv) {
  const options = {
    once: false,
    interval: 3,
    workDir: '/tmp/opencode/avatar-worker',
    python: '',
    keepWork: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--once') options.once = true;
    else if (arg === '--keep-work') options.keepWork = true;
    else if (arg === '--interval') options.interval = Math.max(0.5, Number(argv[++i]) || 3);
    else if (arg === '--work-dir') options.workDir = resolve(argv[++i] || options.workDir);
    else if (arg === '--python') options.python = argv[++i] || '';
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/avatar-worker.mjs [--once] [--interval 3] [--work-dir path] [--python path] [--keep-work]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

function log(message) {
  const now = new Date().toISOString().slice(11, 19);
  console.log(`[worker ${now}] ${message}`);
}

function describeError(error) {
  if (error && typeof error === 'object' && 'message' in error) return String(error.message);
  return error instanceof Error ? error.message : String(error);
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function findOmgPython(explicit) {
  const candidates = [];
  if (explicit) candidates.push(explicit);
  if (process.env.OMG_PY) candidates.push(process.env.OMG_PY);
  const researchRoots = [
    process.env.AVATAR_RESEARCH_DIR,
    join(homedir(), 'VSCodeProjects', 'avatar-research'),
    join(homedir(), 'avatar-research'),
    resolve(ROOT, '..', 'avatar-research'),
  ].filter(Boolean);
  for (const root of researchRoots) {
    if (process.env.OMG_PY) break;
    candidates.push(join(root, '.venv-omg', 'bin', 'python'));
  }
  candidates.push('python3');
  for (const candidate of candidates) {
    if (candidate === 'python3') return candidate;
    const path = resolve(candidate);
    if (!existsSync(path)) continue;
    try {
      accessSync(path, constants.X_OK);
      return path;
    } catch {
      // Continue looking.
    }
  }
  throw new Error(
    'OMG-Avatar Python interpreter not found. Set OMG_PY (e.g. ~/VSCodeProjects/avatar-research/.venv-omg/bin/python) or pass --python.',
  );
}

const supabaseUrl = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').trim();
const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
if (!supabaseUrl || !serviceKey) {
  console.error('Missing Supabase configuration.');
  console.error('Add to .env.local (do NOT prefix with VITE_):');
  console.error('  SUPABASE_SERVICE_ROLE_KEY=...');
  console.error('VITE_SUPABASE_URL is reused as the project URL; alternatively set SUPABASE_URL.');
  process.exit(2);
}

const supabase = createClient(supabaseUrl, serviceKey, {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
});

async function updateJob(id, patch) {
  const { error } = await supabase.from('avatar_jobs').update(patch).eq('id', id);
  if (error) throw error;
}

async function claimNextJob() {
  const { data, error } = await supabase
    .from('avatar_jobs')
    .select('*')
    .eq('status', 'queued')
    .order('created_at', { ascending: true })
    .limit(5);
  if (error) throw error;
  for (const job of data ?? []) {
    const { data: claimed, error: claimError } = await supabase
      .from('avatar_jobs')
      .update({
        status: 'running',
        started_at: new Date().toISOString(),
        worker: hostname(),
        error: null,
      })
      .eq('id', job.id)
      .eq('status', 'queued')
      .select('*');
    if (claimError) throw claimError;
    if (claimed && claimed.length > 0) return claimed[0];
  }
  return null;
}

function runPipeline(python, args, jobId) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(python, args, {
      cwd: ROOT,
      env: { ...process.env, CUDA_VISIBLE_DEVICES: '', PYTHONUNBUFFERED: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let tail = '';
    const handle = (chunk) => {
      const text = chunk.toString();
      if (text.trim()) {
        process.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
      }
      tail = `${tail}${text}`.slice(-6000);
    };
    child.stdout.on('data', handle);
    child.stderr.on('data', handle);
    child.on('error', (error) => {
      rejectRun(new Error(`Could not start pipeline for job ${jobId}: ${describeError(error)}`));
    });
    child.on('close', (code) => {
      if (code === 0) resolveRun();
      else rejectRun(new Error(`Pipeline failed for job ${jobId} (exit ${code}):\n${tail.trim()}`));
    });
  });
}

async function readPlyVertexCount(zipPath) {
  try {
    const zip = await JSZip.loadAsync(readFileSync(zipPath));
    const name = Object.keys(zip.files).find((entry) => entry.endsWith('offset.ply'));
    if (!name) return null;
    const bytes = await zip.files[name].async('uint8array');
    const header = Buffer.from(bytes.subarray(0, Math.min(bytes.length, 2048))).toString('utf8');
    const match = header.match(/element\s+vertex\s+(\d+)/);
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

function defaultSubtitle(mode, splats, zipSize) {
  const fallback =
    mode === 'lam-20k' || mode === 'lam-20k-reduced' || mode === 'omg-20k'
      ? '20,018'
      : mode === 'lam-80k' || mode === 'lam-80k-reduced'
        ? '79,936'
        : mode === 'uika-82k' || mode === 'uika-82k-reduced'
          ? '82,564'
          : '85,000';
  const count = splats ? splats.toLocaleString('en-US') : fallback;
  const mb = (zipSize / 1_000_000).toFixed(1);
  const reduced = mode.endsWith('-reduced');
  const morphLabel = reduced ? '30 ARKit morphs' : '51 ARKit morphs';
  if (mode === 'hybrid-80k') {
    return `Hybrid 80k · OMG face + LAM ears/hat/eyes · ${count} Gaussians · ${mb} MB ZIP`;
  }
  if (mode === 'lam-20k' || mode === 'lam-20k-reduced') {
    return `LAM-20K${reduced ? ' reduced' : ''} · ${morphLabel} · ${count} Gaussians · ${mb} MB ZIP`;
  }
  if (mode === 'lam-80k' || mode === 'lam-80k-reduced') {
    return `LAM 80k${reduced ? ' reduced' : ''} · LAM-20K upsampled · ${morphLabel} · ${count} Gaussians · ${mb} MB ZIP`;
  }
  if (mode === 'omg-80k' || mode === 'omg-20k') {
    return `${MODES[mode]?.label ?? 'OMG'} · OMG-Avatar · ${count} Gaussians · ${mb} MB ZIP`;
  }
  if (mode === 'uika-82k' || mode === 'uika-82k-reduced') {
    return `UIKA 82k${reduced ? ' reduced' : ''} · UIKA-only · ${morphLabel} · ${count} Gaussians · ${mb} MB ZIP`;
  }
  return `LAM-20K · ${count} Gaussians · ${mb} MB ZIP`;
}

async function upsertAvatarRow(job, resultUrl, storagePath, subtitle, shareToken = null) {
  const { data: existing, error: existingError } = await supabase
    .from('avatars')
    .select('id, is_default, sort_order, tts_engine, tts_voice')
    .eq('id', job.avatar_id)
    .maybeSingle();
  if (existingError) throw existingError;

  let sortOrder = 0;
  let isDefault = false;
  if (existing) {
    sortOrder = Number(existing.sort_order) || 0;
    isDefault = Boolean(existing.is_default);
  } else {
    const { data: rows, error: rowsError } = await supabase
      .from('avatars')
      .select('sort_order')
      .order('sort_order', { ascending: false })
      .limit(1);
    if (rowsError) throw rowsError;
    sortOrder = rows && rows.length > 0 ? (Number(rows[0].sort_order) || 0) + 10 : 0;
    isDefault = !rows || rows.length === 0;
  }

  const { error } = await supabase.from('avatars').upsert(
    {
      id: job.avatar_id,
      label: job.label,
      subtitle,
      url: resultUrl,
      storage_path: storagePath,
      share_token: shareToken,
      published: Boolean(job.published),
      is_default: isDefault && Boolean(job.published),
      sort_order: sortOrder,
      tts_engine: existing?.tts_engine ?? 'pocket',
      tts_voice: existing?.tts_voice ?? 'alba',
      thumbnail_url: null,
    },
    { onConflict: 'id' },
  );
  if (error) throw error;
}

async function processJob(job, options, python) {
  const started = Date.now();
  const jobDir = join(options.workDir, job.id);
  mkdirSync(jobDir, { recursive: true });
  try {
    const modeInfo = MODES[job.mode];
    if (!modeInfo) throw new Error(`Unsupported avatar job mode: ${job.mode}`);

    const { data: sourceBlob, error: downloadError } = await supabase.storage
      .from('portraits')
      .download(job.source_path);
    if (downloadError || !sourceBlob) {
      throw new Error(`Portrait download failed: ${downloadError?.message ?? 'empty response'}`);
    }
    const sourceBuffer = Buffer.from(await sourceBlob.arrayBuffer());
    const ext = (job.source_path.split('.').pop() || 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '') || 'jpg';
    const sourceImagePath = join(jobDir, `portrait-source.${ext}`);
    writeFileSync(sourceImagePath, sourceBuffer);
    const imagePath = join(jobDir, 'portrait.png');
    await runPipeline(python, ['-c', FLATTEN_PORTRAIT_PY, sourceImagePath, imagePath], job.id);

    const zipPath = join(jobDir, `${job.avatar_id}.zip`);
    const pipelineWorkDir = join(jobDir, 'work');
    mkdirSync(pipelineWorkDir, { recursive: true });
    log(`job ${job.id}: building ${job.avatar_id} with ${modeInfo.label}…`);
    const pipelineArgs = [
      join(ROOT, 'scripts', 'omg', 'test_omg_80k.py'),
      imagePath,
      '--mode', modeInfo.mode,
    ];
    if (modeInfo.verts) pipelineArgs.push('--verts', modeInfo.verts);
    if (modeInfo.morphs) pipelineArgs.push('--morph-names', modeInfo.morphs);
    pipelineArgs.push('--out', zipPath, '--name', job.avatar_id, '--work-dir', pipelineWorkDir);
    await runPipeline(python, pipelineArgs, job.id);
    if (!existsSync(zipPath)) throw new Error('Pipeline finished without producing an avatar ZIP.');
    const zipSize = statSync(zipPath).size;
    const splats = await readPlyVertexCount(zipPath);
    const zipBuffer = readFileSync(zipPath);
    const published = Boolean(job.published);
    const shareToken = published ? null : randomBytes(32).toString('base64url');
    const storagePath = published ? `${job.avatar_id}.zip` : `${shareToken}/${job.avatar_id}.zip`;
    const bucket = published ? 'avatars' : 'avatar-private';
    const { error: uploadError } = await supabase.storage
      .from(bucket)
      .upload(storagePath, zipBuffer, { upsert: true, contentType: 'application/zip' });
    if (uploadError) throw new Error(`Avatar ZIP upload failed: ${uploadError.message}`);

    let resultUrl = '';
    if (published) {
      const { data: publicUrlData } = supabase.storage.from('avatars').getPublicUrl(storagePath);
      resultUrl = `${publicUrlData.publicUrl}?v=${Date.now()}`;
    }
    const subtitle = (job.subtitle || '').trim() || defaultSubtitle(job.mode, splats, zipSize);
    await upsertAvatarRow(job, resultUrl, storagePath, subtitle, shareToken);
    await updateJob(job.id, {
      status: 'done',
      result_url: resultUrl || null,
      error: null,
      completed_at: new Date().toISOString(),
    });
    const { error: cleanupError } = await supabase.storage.from('portraits').remove([job.source_path]);
    if (cleanupError) log(`job ${job.id}: warning: could not remove source portrait: ${cleanupError.message}`);
    log(
      `job ${job.id}: done — ${job.avatar_id}, ${splats ? splats.toLocaleString('en-US') : '?'} splats, ` +
      `${(zipSize / 1_000_000).toFixed(2)} MB, ${((Date.now() - started) / 1000).toFixed(1)}s`,
    );
    if (!options.keepWork) rmSync(jobDir, { recursive: true, force: true });
  } catch (error) {
    const message = describeError(error);
    log(`job ${job.id}: failed — ${message}`);
    try {
      await updateJob(job.id, {
        status: 'error',
        error: message.slice(0, 4000),
        completed_at: new Date().toISOString(),
      });
    } catch (updateError) {
      log(`job ${job.id}: could not record error — ${describeError(updateError)}`);
    }
    if (!options.keepWork) rmSync(jobDir, { recursive: true, force: true });
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  options.workDir = resolve(options.workDir);
  mkdirSync(options.workDir, { recursive: true });
  const python = findOmgPython(options.python);
  log(`using Python: ${python}`);
  log(`polling ${supabaseUrl} for queued avatar jobs${options.once ? ' (once)' : ` every ${options.interval}s`}`);

  let stopping = false;
  process.on('SIGINT', () => {
    stopping = true;
    log('stopping after the current poll/job…');
  });
  process.on('SIGTERM', () => {
    stopping = true;
    log('stopping after the current poll/job…');
  });

  do {
    let job = null;
    try {
      job = await claimNextJob();
    } catch (error) {
      log(`poll failed — ${describeError(error)}`);
      if (options.once) process.exitCode = 1;
      else await sleep(options.interval * 1000);
      continue;
    }
    if (job) {
      await processJob(job, options, python);
      if (options.once) return;
      continue;
    }
    if (options.once) {
      log('no queued avatar jobs.');
      return;
    }
    await sleep(options.interval * 1000);
  } while (!stopping);
}

main().catch((error) => {
  console.error(`[worker] fatal: ${describeError(error)}`);
  process.exit(1);
});
