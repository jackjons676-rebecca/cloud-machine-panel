// Local control panel for ephemeral GitHub Actions cloud machines.
// Portable: enter any forked repo address, set the required secrets, pick how
// many machines to start, and press one button.
//
// Zero dependencies — needs Node 18+, `gh` logged in, and Tailscale running.
//
//   node app.mjs                 (or double-click start.bat)
//   node app.mjs work            (profile "work": config.work.json + its own port)
//   node app.mjs work --port 6050 --no-open

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const HOST = '127.0.0.1';

// --- CLI: profiles let several independent instances run side by side on one
// computer (e.g. one per GitHub account / repo).
const rawArgs = process.argv.slice(2);
function argValue(name) {
  const i = rawArgs.indexOf('--' + name);
  if (i >= 0 && rawArgs[i + 1]) return rawArgs[i + 1];
  const pref = rawArgs.find((a) => a.startsWith('--' + name + '='));
  if (pref) return pref.slice(name.length + 3);
  return '';
}
const positional = rawArgs.find((a) => !a.startsWith('--') && rawArgs[rawArgs.indexOf(a) - 1]?.startsWith('--') !== true);
const PROFILE = (argValue('profile') || positional || process.env.PROFILE || '')
  .trim()
  .replace(/[^A-Za-z0-9_-]/g, '');
const NO_OPEN = rawArgs.includes('--no-open') || process.env.NO_OPEN === '1';
function profilePort(name) {
  let h = 0;
  for (const ch of String(name)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return 5100 + (h % 800);
}
const PORT = Number(argValue('port') || process.env.PORT) || (PROFILE ? profilePort(PROFILE) : 5055);
const CONFIG_PATH = path.join(__dirname, PROFILE ? `config.${PROFILE}.json` : 'config.json');
const RESTART_PATH = path.join(__dirname, PROFILE ? `restart-state.${PROFILE}.json` : 'restart-state.json');

const DEFAULT_CONFIG = {
  account: '', // empty = use the active `gh` account
  repo: 'sadeghbiglar/github-cloud-machine',
  templateRepo: 'sadeghbiglar/github-cloud-machine',
  projectRepo: '', // optional project repo cloned into /home/runner/workspace
  workflow: 'machine.yml',
  branch: 'main',
  baseName: 'box',
  machineCount: 1,
  sshUser: 'runner',
  password: '',
  ports: { router: 20128 },
  stopVariable: 'MACHINE_STOP',
  timeoutMinutes: 330,
};

const ACTIVE_STATUSES = ['in_progress', 'queued', 'waiting', 'pending', 'requested', 'action_required'];

function isValidRepo(r) {
  return /^[^/\s]+\/[^/\s]+$/.test(String(r || ''));
}

// Serialize mutating actions so a double-click / two tabs can never dispatch
// two fleets or race stop+start against each other.
let actionChain = Promise.resolve();
function serialize(fn) {
  const next = actionChain.then(fn, fn);
  actionChain = next.then(
    () => {},
    () => {}
  );
  return next;
}

// ---------------------------------------------------------------- config ----

function normalizeConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const cfg = {
    ...DEFAULT_CONFIG,
    ...src,
    ports: { ...DEFAULT_CONFIG.ports, ...(src.ports || {}) },
  };
  cfg.machineCount = clampCount(cfg.machineCount);
  cfg.timeoutMinutes = Number(cfg.timeoutMinutes) || DEFAULT_CONFIG.timeoutMinutes;
  cfg.ports.router = Number(cfg.ports.router) || DEFAULT_CONFIG.ports.router;
  cfg.projectRepo = String(cfg.projectRepo || '').trim();
  cfg.baseName = String(cfg.baseName || DEFAULT_CONFIG.baseName)
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/^-+|-+$/g, '') || DEFAULT_CONFIG.baseName;
  return cfg;
}

function clampCount(v) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(10, n);
}

function loadConfig() {
  try {
    return normalizeConfig(JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')));
  } catch {
    // A fresh named profile gets its own machine-name prefix (= profile name)
    // so its Tailscale nodes never collide with the default profile's `box-*`.
    const c = normalizeConfig(PROFILE ? { baseName: PROFILE } : {});
    try {
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(c, null, 2));
    } catch {}
    return c;
  }
}

function saveConfig(next) {
  config = normalizeConfig(next);
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
}

let config = loadConfig();

// ------------------------------------------------------------------ utils ---

function run(cmd, args, { timeout = 30000, env } = {}) {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { timeout, windowsHide: true, maxBuffer: 16 * 1024 * 1024, env: env || process.env },
      (err, stdout, stderr) => {
        resolve({
          code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          error: err || null,
        });
      }
    );
  });
}

// ----------------------------------------------------------------- github ---

let tokenCache = { value: '', at: 0 };
let identityCache = { login: '', at: 0 };

// Turn raw API/CLI/network errors into actionable Persian messages that tell
// the user exactly what to fix before pressing the button again.
function friendlyError(e) {
  const status = e && e.status;
  const msg = String((e && e.message) || e || '');
  if (status === 404) {
    return new Error(
      `ریپوی «${config.repo}» روی گیت‌هاب پیدا نشد. در ⚙️ تنظیمات آدرس ریپو را درست کن یا دکمه «🍴 فورک قالب به حساب من» را بزن.`
    );
  }
  if (status === 403) {
    return new Error(
      `دسترسی کافی به ریپوی «${config.repo}» نیست. حساب gh فعلی باید مالک یا ادمین این ریپو باشد (gh auth status را چک کن).`
    );
  }
  if (status === 401) {
    return new Error('توکن GitHub نامعتبر است. در ترمینال دوباره `gh auth login` را اجرا کن.');
  }
  if (/fetch failed|ECONN|ETIMEDOUT|TLS|socket|network|other side closed/i.test(msg)) {
    return new Error('اتصال به گیت‌هاب برقرار نشد (اینترنت/شبکه). چند لحظه صبر کن و دوباره امتحان کن.');
  }
  return e instanceof Error ? e : new Error(msg);
}

async function ghToken(force = false) {
  if (!force && tokenCache.value && Date.now() - tokenCache.at < 5 * 60 * 1000) {
    return tokenCache.value;
  }
  let tok = '';
  if (config.account) {
    const r = await run('gh', ['auth', 'token', '-u', config.account]);
    tok = r.stdout.trim();
  }
  if (!tok) {
    const r = await run('gh', ['auth', 'token']);
    tok = r.stdout.trim();
  }
  if (!tok) {
    throw new Error('ورود GitHub CLI پیدا نشد. یکبار در ترمینال `gh auth login` را اجرا کن.');
  }
  tokenCache = { value: tok, at: Date.now() };
  return tok;
}

async function ghApi(method, apiPath, body, retried = false) {
  const token = await ghToken();
  let res;
  try {
    res = await fetch('https://api.github.com' + apiPath, {
      method,
      headers: {
        Authorization: 'Bearer ' + token,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'gh-server-app',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    // transient network blip (DNS hiccup etc.) — retry once
    if (!retried) {
      await new Promise((r) => setTimeout(r, 700));
      return ghApi(method, apiPath, body, true);
    }
    throw e;
  }
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {}
  if (res.status === 401 && !retried) {
    tokenCache = { value: '', at: 0 };
    await ghToken(true);
    return ghApi(method, apiPath, body, true);
  }
  if (!res.ok) {
    const msg = data?.message || text.slice(0, 300) || res.statusText;
    const e = new Error(`GitHub API ${res.status}: ${msg}`);
    e.status = res.status;
    throw e;
  }
  return data;
}

async function getGithubIdentity() {
  if (identityCache.login && Date.now() - identityCache.at < 5 * 60 * 1000) {
    return { login: identityCache.login, configuredAccount: config.account || '' };
  }
  try {
    const u = await ghApi('GET', '/user');
    identityCache = { login: u?.login || '', at: Date.now() };
    return { login: u?.login || null, configuredAccount: config.account || '' };
  } catch {
    return { login: null, configuredAccount: config.account || '' };
  }
}

// A 404 from the workflow-runs endpoint does NOT always mean "repo missing":
// on a freshly forked repo GitHub keeps workflows disabled (`disabled_fork`),
// so the workflow and its runs endpoints 404 even though the repo exists.
// Figure out which one it is so the UI can show the right fix.
async function detectRepoProblem(e, repo) {
  if (e?.status !== 404) {
    const fe = friendlyError(e);
    return { status: e?.status || 0, kind: 'other', message: fe.message };
  }
  try {
    await ghApi('GET', `/repos/${repo}`);
  } catch (e2) {
    const fe = friendlyError(e2);
    return { status: e2?.status || 0, kind: 'repo_not_found', message: fe.message };
  }
  let workflows = [];
  try {
    const d = await ghApi('GET', `/repos/${repo}/actions/workflows`);
    workflows = d?.workflows || [];
  } catch {}
  const wf = workflows.find((w) =>
    String(w.path || '').toLowerCase().endsWith('/' + String(config.workflow).toLowerCase())
  );
  if (!wf) {
    return {
      status: 404,
      kind: 'actions_disabled',
      message: `ریپوی «${repo}» هست، ولی اکشن‌های گیت‌هاب برایش فعال نیستند یا فایل ${config.workflow} پیدا نشد. اگر تازه فورک کرده‌ای، دکمه «🔓 فعال‌سازی اکشن‌ها» را بزن (یا در گیت‌هاب: تب Actions ← Enable workflows).`,
    };
  }
  if (wf.state !== 'active') {
    return {
      status: 404,
      kind: 'workflow_disabled',
      message: `ورک‌فلوی ${config.workflow} در «${repo}» غیرفعال است (${wf.state}). دکمه «🔓 فعال‌سازی اکشن‌ها» را بزن.`,
    };
  }
  return {
    status: 404,
    kind: 'workflow_not_found',
    message: `ورک‌فلوی ${config.workflow} در «${repo}» در دسترس نیست. مطمئن شو فورک کامل است و فایل .github/workflows/${config.workflow} وجود دارد.`,
  };
}

// Enable GitHub Actions for a forked repo: first flip the repo-level Actions
// permission (which registers the workflows on a fresh fork), then enable the
// machine workflow itself.
async function enableActionsFor(repo) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      await ghApi('PUT', `/repos/${repo}/actions/permissions`, { enabled: true });
      break;
    } catch (e) {
      // a brand-new fork can 404 for a few seconds while GitHub creates it
      if (e.status === 404 && attempt < 4) {
        await new Promise((r) => setTimeout(r, 1500));
        continue;
      }
      throw e;
    }
  }
  let wf = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const d = await ghApi('GET', `/repos/${repo}/actions/workflows`);
    const list = d?.workflows || [];
    wf =
      list.find((w) =>
        String(w.path || '').toLowerCase().endsWith('/' + String(config.workflow).toLowerCase())
      ) ||
      list.find((w) => String(w.name || '').toLowerCase() === 'machine') ||
      list[0] ||
      null;
    if (wf) break;
    await new Promise((r) => setTimeout(r, 1500));
  }
  if (!wf) {
    throw new Error(
      `ورک‌فلوی ${config.workflow} در ریپوی «${repo}» پیدا نشد. مطمئن شو فورک کامل است (فایل .github/workflows/${config.workflow} وجود دارد).`
    );
  }
  if (wf.state !== 'active') {
    await ghApi('PUT', `/repos/${repo}/actions/workflows/${wf.id}/enable`);
  }
  return wf;
}

async function actionEnableActions() {
  const wf = await enableActionsFor(config.repo);
  return { ok: true, message: `اکشن‌های گیت‌هاب فعال شد ✅ (${wf.name || config.workflow})` };
}

async function getRuns(perPage = 10) {
  const data = await ghApi(
    'GET',
    `/repos/${config.repo}/actions/workflows/${encodeURIComponent(config.workflow)}/runs?per_page=${perPage}`
  );
  return data?.workflow_runs || [];
}

async function dispatchWorkflow() {
  await ghApi(
    'POST',
    `/repos/${config.repo}/actions/workflows/${encodeURIComponent(config.workflow)}/dispatches`,
    {
      ref: config.branch,
      inputs: {
        machines: String(config.machineCount),
        base_name: config.baseName,
      },
    }
  );
}

let varsCache = { at: 0, map: {} };
async function getRepoVariables(force = false) {
  if (!force && varsCache.at && Date.now() - varsCache.at < 4000) return varsCache.map;
  try {
    const d = await ghApi('GET', `/repos/${config.repo}/actions/variables?per_page=100`);
    const map = {};
    for (const v of d?.variables || []) map[v.name] = String(v.value);
    varsCache = { at: Date.now(), map };
    return map;
  } catch {
    return {};
  }
}

// Stop flags hold the run id they target (`MACHINE_STOP` = whole fleet,
// `MACHINE_STOP_<n>` = one machine), so a value left from an older run never
// affects a newer fleet — no cleanup step needed before the next dispatch.
function isStopRequestedFor(vars, runId, index) {
  if (!runId) return false;
  const id = String(runId);
  if (vars[config.stopVariable] === id) return true;
  if (index != null && vars[`${config.stopVariable}_${index}`] === id) return true;
  return false;
}

async function getStopFlag(runId) {
  return isStopRequestedFor(await getRepoVariables(), runId);
}

// Older runs (started before the run-id-scoped stop flags existed) check for
// `MACHINE_STOP=1`; runs on the current workflow check for their own run id.
const legacyRunCache = new Map();
async function runIsLegacy(runId) {
  if (legacyRunCache.has(runId)) return legacyRunCache.get(runId);
  let legacy = false;
  try {
    const jd = await ghApi('GET', `/repos/${config.repo}/actions/runs/${runId}/jobs?per_page=5`);
    const jobs = jd?.jobs || [];
    const job = jobs.find((j) => String(j.name || '').startsWith('machine')) || jobs[0];
    const names = (job?.steps || []).map((s) => String(s.name || ''));
    legacy = names.length > 0 && !names.some((n) => n.startsWith('11b.') || n.startsWith('0. '));
    legacyRunCache.set(runId, legacy);
  } catch {}
  return legacy;
}

async function stopValueFor(runId) {
  return (await runIsLegacy(runId)) ? '1' : String(runId);
}

async function clearManualStop() {
  await setVariable('MANUAL_STOP', '0').catch(() => {});
}

async function setVariable(name, value) {
  varsCache.at = 0;
  try {
    await ghApi('PATCH', `/repos/${config.repo}/actions/variables/${encodeURIComponent(name)}`, {
      name,
      value: String(value),
    });
  } catch (e) {
    if (e.status === 404) {
      await ghApi('POST', `/repos/${config.repo}/actions/variables`, {
        name,
        value: String(value),
      });
    } else {
      throw e;
    }
  }
}

async function deleteVariable(name) {
  varsCache.at = 0;
  try {
    await ghApi('DELETE', `/repos/${config.repo}/actions/variables/${encodeURIComponent(name)}`);
  } catch {}
}

async function setStopFlag(value) {
  await setVariable(config.stopVariable, value);
}

// Keep the scheduled (cron) runs in sync with what the user configured here.
async function syncRepoVariables() {
  await setVariable('MACHINE_COUNT', config.machineCount).catch(() => {});
  await setVariable('MACHINE_NAME', config.baseName).catch(() => {});
  if (config.projectRepo) {
    await setVariable('PROJECT_REPO', config.projectRepo).catch(() => {});
  } else {
    await deleteVariable('PROJECT_REPO');
  }
}

// ----------------------------------------------------------------- secrets ---

const SECRET_NAME_RE = /^[A-Z][A-Z0-9_]*$/;

async function listSecrets() {
  const data = await ghApi('GET', `/repos/${config.repo}/actions/secrets?per_page=100`);
  return (data?.secrets || []).map((s) => ({ name: s.name, updated_at: s.updated_at }));
}

async function setSecret(name, value) {
  if (!SECRET_NAME_RE.test(name)) throw new Error('نام سکرت نامعتبر است (فقط حروف بزرگ، عدد و _).');
  if (!String(value ?? '').trim()) throw new Error('مقدار سکرت خالی است.');

  // Check the repo is reachable with the current gh account before calling gh.
  try {
    await ghApi('GET', `/repos/${config.repo}`);
  } catch (e) {
    throw friendlyError(e);
  }

  const token = await ghToken();
  let lastErr = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    const r = await run(
      'gh',
      ['secret', 'set', name, '--repo', config.repo, '--body', String(value)],
      { timeout: 60000, env: { ...process.env, GH_TOKEN: token } }
    );
    if (r.code === 0) return;
    lastErr = (r.stderr || r.stdout || '').trim();
    const networky = /dial|timeout|TLS|EOF|connection|no such host|socket|other side closed/i.test(lastErr);
    if (networky && attempt < 2) {
      await new Promise((res) => setTimeout(res, 900));
      continue;
    }
    break;
  }
  if (/not found|could not resolve/i.test(lastErr)) {
    throw new Error(
      `ریپوی «${config.repo}» پیدا نشد. اول آن را فورک کن (دکمه 🍴) یا آدرس ریپو را در ⚙️ تنظیمات درست کن.`
    );
  }
  if (/HTTP 403|forbidden|must have admin|Resource not accessible/i.test(lastErr)) {
    throw new Error(
      `دسترسی ادمین روی ریپوی «${config.repo}» لازم است. با حسابی که مالک/ادمین ریپو است وارد شو (gh auth status).`
    );
  }
  if (/HTTP 401|bad credentials|authentication/i.test(lastErr)) {
    throw new Error('توکن GitHub نامعتبر است؛ در ترمینال دوباره `gh auth login` را اجرا کن.');
  }
  if (/dial|timeout|TLS|EOF|connection|no such host|socket/i.test(lastErr)) {
    throw new Error('اتصال به گیت‌هاب برقرار نشد (شبکه). چند لحظه صبر کن و دوباره «ذخیره» را بزن.');
  }
  throw new Error('ثبت سکرت ناموفق بود: ' + (lastErr || 'خطای نامشخص'));
}

async function deleteSecret(name) {
  if (!SECRET_NAME_RE.test(name)) throw new Error('نام سکرت نامعتبر است');
  await ghApi('DELETE', `/repos/${config.repo}/actions/secrets/${encodeURIComponent(name)}`);
}

// -------------------------------------------------------------- tailscale ---

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function getTailscaleMachines() {
  const r = await run('tailscale', ['status', '--json'], { timeout: 15000 });
  if (!r.stdout) {
    return {
      machines: [],
      online: [],
      error: 'Tailscale در دسترس نیست (tailscaled اجرا نشده؟)',
    };
  }
  let j;
  try {
    j = JSON.parse(r.stdout);
  } catch {
    return { machines: [], online: [], error: 'پاسخ Tailscale قابل خواندن نبود' };
  }
  const base = config.baseName.toLowerCase();
  const re = new RegExp('^' + escapeRegex(base) + '-(\\d+)$');
  const machines = [];
  const consider = (hostName, ips, online) => {
    const hn = String(hostName || '').toLowerCase();
    const m = re.exec(hn);
    if (!m) return;
    machines.push({
      name: String(hostName),
      index: Number(m[1]),
      ip: (ips || [])[0] || null,
      online: !!online,
    });
  };
  const self = j.Self;
  if (self) consider(self.HostName, self.TailscaleIPs, true);
  for (const p of Object.values(j.Peer || {})) {
    consider(p.HostName, p.TailscaleIPs, p.Online);
  }
  machines.sort((a, b) => a.index - b.index);
  const online = machines.filter((m) => m.online && m.ip);
  return { machines, online };
}

function machineLinks(m, laravel) {
  return {
    name: m.name,
    index: m.index,
    ip: m.ip,
    online: m.online,
    ssh: `ssh ${config.sshUser}@${m.ip}`,
    router: `http://${m.ip}:${config.ports.router}`,
    pgadmin: `http://${m.ip}:5050`,
    laravel: laravel ? `http://${m.ip}:8000` : null,
  };
}

let laravelCache = { slug: '', value: false, at: 0 };

// Does the configured project repo look like a Laravel app (has `artisan`)?
// Used to show the Laravel :8000 link on each machine card.
async function projectIsLaravel() {
  const raw = String(config.projectRepo || '').trim();
  if (!raw) return false;
  const slug = raw
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '');
  if (!isValidRepo(slug)) return false;
  if (laravelCache.slug === slug && Date.now() - laravelCache.at < 5 * 60 * 1000) {
    return laravelCache.value;
  }
  let value = false;
  try {
    await ghApi('GET', `/repos/${slug}/contents/artisan`);
    value = true;
  } catch {}
  laravelCache = { slug, value, at: Date.now() };
  return value;
}

// ------------------------------------------------------------------ state ---

let restartJob = null; // { oldRunId, startedAt }
let restartTimer = null;

async function buildState() {
  // Tailscale + GitHub calls run in parallel; variables/identity/laravel are
  // cached for a few minutes so a 3s poll stays fast.
  const tsPromise = getTailscaleMachines();

  // A missing/inaccessible repo must NOT break the whole state response:
  // the UI needs the config + a clear repoError to guide the user.
  let runs = [];
  let repoError = null;
  if (!isValidRepo(config.repo)) {
    repoError = {
      status: 0,
      kind: 'invalid_repo',
      message: 'آدرس ریپو نامعتبر است. در ⚙️ تنظیمات باید به شکل owner/name باشد (مثل username/github-cloud-machine).',
    };
  } else {
    try {
      runs = await getRuns(10);
    } catch (e) {
      repoError = await detectRepoProblem(e, config.repo);
    }
  }
  const ts = await tsPromise;
  let github;
  let vars;
  let laravel;
  if (repoError) {
    github = await getGithubIdentity();
    vars = {};
    laravel = false;
  } else {
    [github, vars, laravel] = await Promise.all([
      getGithubIdentity(),
      getRepoVariables(),
      projectIsLaravel(),
    ]);
  }
  const active = repoError ? null : runs.find((r) => ACTIVE_STATUSES.includes(r.status));
  const latestCompleted = repoError ? null : runs.find((r) => r.status === 'completed');

  let steps = [];
  let currentStep = null;
  let stepsDone = 0;
  let stepsTotal = 0;
  let progress = 0;
  let expectedMachines = config.machineCount;
  let machineRuns = [];
  const runsSource = active || latestCompleted || null;

  if (runsSource) {
    try {
      const jd = await ghApi(
        'GET',
        `/repos/${config.repo}/actions/runs/${runsSource.id}/jobs?per_page=30`
      );
      const jobs = jd?.jobs || [];
      const machineJobs = jobs.filter((j) => /^machine\s*\(/i.test(String(j.name || '')));
      if (machineJobs.length) expectedMachines = machineJobs.length;
      for (const j of machineJobs) {
        const mm = /^machine\s*\((\d+)\)/i.exec(String(j.name || ''));
        const idx = mm ? Number(mm[1]) : machineRuns.length + 1;
        const jsteps = (j.steps || []).map((s) => ({
          number: s.number,
          name: s.name,
          status: s.status,
          conclusion: s.conclusion,
        }));
        const cur = jsteps.find((s) => s.status === 'in_progress');
        const failed = jsteps.find(
          (s) => s.status === 'completed' && s.conclusion && !['success', 'skipped'].includes(s.conclusion)
        );
        const done = jsteps.filter((s) => s.status === 'completed').length;
        machineRuns.push({
          index: idx,
          name: `${config.baseName}-${idx}`,
          status: j.status,
          conclusion: j.conclusion,
          currentStep: cur ? cur.name : jsteps.find((s) => s.status === 'queued')?.name || null,
          failedStep: failed ? failed.name : null,
          steps: jsteps,
          stepsDone: done,
          stepsTotal: jsteps.length,
          progress: jsteps.length ? Math.round((done / jsteps.length) * 100) : 0,
          jobUrl: j.html_url || null,
          startedAt: j.started_at || null,
          completedAt: j.completed_at || null,
        });
      }
      machineRuns.sort((a, b) => a.index - b.index);

      // summary for the hero card: prefer a machine job that is still running
      const job =
        machineJobs.find((j) => j.status === 'in_progress') ||
        machineJobs.find((j) => j.status === 'queued') ||
        machineJobs[0] ||
        jobs[0];
      if (job?.steps?.length) {
        steps = job.steps.map((s) => ({
          number: s.number,
          name: s.name,
          status: s.status,
          conclusion: s.conclusion,
        }));
        stepsTotal = steps.length;
        stepsDone = steps.filter((s) => s.status === 'completed').length;
        const cur = steps.find((s) => s.status === 'in_progress');
        currentStep = cur ? cur.name : steps.find((s) => s.status === 'queued')?.name || null;
        progress = stepsTotal ? Math.round((stepsDone / stepsTotal) * 100) : 0;
      }
    } catch {}
  }

  const legacyRun = !!(
    active &&
    steps.length > 0 &&
    !steps.some((s) => String(s.name || '').startsWith('11b.') || String(s.name || '').startsWith('0. '))
  );
  const stopping =
    active && active.status === 'in_progress'
      ? isStopRequestedFor(vars, active.id) || (legacyRun && vars[config.stopVariable] === '1')
      : false;
  const manualStop = !active && vars.MANUAL_STOP === '1';

  // Tailscale joins at step 5, but 9Router/Hermes are only up around step 11.
  // Report `live` only once those services are ready (step 12+ or the last few
  // steps remaining).
  const curName = String(currentStep || '');
  const servicesUp = !!(
    active &&
    active.status === 'in_progress' &&
    (curName.startsWith('12.') ||
      curName.startsWith('13.') ||
      curName.startsWith('14.') ||
      (stepsTotal > 0 && stepsDone >= stepsTotal - 3))
  );
  const anyOnline = ts.online.length > 0;
  // Nodes whose name matches this profile's prefix exist, but this repo has no
  // run at all — they almost certainly belong to another profile/repo that
  // shares the same prefix on the same tailnet. Don't claim them.
  const tailnetOnly = !runsSource && anyOnline;

  let state;
  if (active) {
    if (active.status !== 'in_progress') state = 'queued';
    else if (stopping) state = 'stopping';
    else if (anyOnline && servicesUp) state = 'live';
    else state = 'starting';
  } else if (anyOnline && !tailnetOnly) {
    state = 'live';
  } else if (latestCompleted && ['failure', 'startup_failure'].includes(latestCompleted.conclusion)) {
    state = 'failed';
  } else {
    state = 'off';
  }

  const now = Date.now();
  const elapsedSec = active
    ? Math.max(0, Math.round((now - new Date(active.created_at).getTime()) / 1000))
    : 0;
  const remainingSec = active ? Math.max(0, config.timeoutMinutes * 60 - elapsedSec) : 0;

  return {
    ok: true,
    now,
    profile: PROFILE || '',
    config: { ...config },
    repoError,
    github,
    // Only show machine cards while a run is active or some machine is still
    // online; after a finished run their cards shouldn't linger in the list.
    machineRuns: active || ts.online.length > 0 ? machineRuns : [],
    runsSource: runsSource ? { id: runsSource.id, active: !!active } : null,
    tailnetOnly,
    machine: {
      state,
      stopping,
      manualStop,
      legacyRun,
      restarting: !!restartJob,
      expectedMachines,
      run: active
        ? {
            id: active.id,
            status: active.status,
            conclusion: active.conclusion,
            created_at: active.created_at,
            html_url: active.html_url,
            event: active.event,
            elapsedSec,
            remainingSec,
          }
        : null,
      lastRun: latestCompleted
        ? {
            id: latestCompleted.id,
            conclusion: latestCompleted.conclusion,
            created_at: latestCompleted.created_at,
            updated_at: latestCompleted.updated_at,
            html_url: latestCompleted.html_url,
            event: latestCompleted.event,
          }
        : null,
      currentStep,
      steps,
      stepsDone,
      stepsTotal,
      progress,
    },
    tailscale: {
      found: ts.machines.length > 0,
      online: ts.online.length > 0,
      onlineCount: ts.online.length,
      error: ts.error || null,
    },
    project: { repo: config.projectRepo || '', laravel },
    machines: tailnetOnly
      ? []
      : ts.online.map((m) => ({
          ...machineLinks(m, laravel),
          stopping: !!(active && active.status === 'in_progress' && isStopRequestedFor(vars, active.id, m.index)),
        })),
    offlineMachines: ts.machines.filter((m) => !m.online).map((m) => m.name),
  };
}

// ---------------------------------------------------------------- actions ---

async function getRunsOrThrow(perPage = 10) {
  try {
    return await getRuns(perPage);
  } catch (e) {
    const p = await detectRepoProblem(e, config.repo);
    throw new Error(p.message);
  }
}

async function actionStart() {
  const runs = await getRunsOrThrow(10);
  const active = runs.find((r) => ACTIVE_STATUSES.includes(r.status));
  if (active) {
    if (active.status === 'in_progress') {
      const stopping = await getStopFlag(active.id);
      if (stopping) {
        beginRestart(active.id);
        return {
          ok: true,
          restarting: true,
          message: 'ماشین‌ها در حال خاموش شدن‌اند؛ به‌محض پایان بکاپ، مجدداً روشن می‌شوند.',
        };
      }
      return { ok: true, alreadyRunning: true, message: 'سرور هم‌اکنون روشن است.' };
    }
    return { ok: true, alreadyQueued: true, message: 'سرور در صف روشن شدن است.' };
  }
  // Manual start re-enables the 6h cron (MANUAL_STOP=0) and clears any stale
  // stop flag (harmless: flags are run-id scoped anyway).
  await clearManualStop();
  await setStopFlag(0).catch(() => {});
  await syncRepoVariables();
  await dispatchWorkflow();
  return {
    ok: true,
    dispatched: true,
    message: `درخواست روشن شدن ${config.machineCount} ماشین ارسال شد.`,
  };
}

async function actionStop() {
  const runs = await getRunsOrThrow(5);
  const active = runs.find((r) => ACTIVE_STATUSES.includes(r.status));
  if (!active) {
    // already off: still make sure the cron stays quiet until the next manual start
    await setVariable('MANUAL_STOP', '1').catch(() => {});
    return { ok: true, alreadyOff: true, message: 'سرور هم‌اکنون خاموش است؛ روشن‌شدن خودکار (cron) هم متوقف شد.' };
  }
  // manual stop => stay off: scheduled runs skip until the user presses Start
  await setVariable('MANUAL_STOP', '1').catch(() => {});
  if (active.status !== 'in_progress') {
    await ghApi('POST', `/repos/${config.repo}/actions/runs/${active.id}/cancel`);
    return { ok: true, message: 'اجرای در صف لغو شد؛ تا روشن کردن دستی بعدی ماشینی ساخته نمی‌شود.' };
  }
  let graceful = true;
  try {
    await setStopFlag(await stopValueFor(active.id));
  } catch {
    graceful = false;
  }
  if (!graceful) {
    await ghApi('POST', `/repos/${config.repo}/actions/runs/${active.id}/cancel`);
    return {
      ok: true,
      graceful: false,
      message: 'توقف فوری انجام شد (ممکن است بکاپ این دور انجام نشود). تا روشن کردن دستی بعدی ماشینی ساخته نمی‌شود.',
    };
  }
  return {
    ok: true,
    graceful: true,
    message: 'درخواست خاموشی تمیز ارسال شد؛ بکاپ‌گیری و خاموشی تا حدود ۲ دقیقه طول می‌کشد. روشن‌شدن خودکار (cron) هم متوقف شد تا خودت «روشن کردن» را بزنی.',
  };
}

async function actionStopMachine(name) {
  if (!name) throw new Error('نام ماشین مشخص نیست.');
  const ts = await getTailscaleMachines();
  let index = null;
  const online = ts.machines.find((x) => x.name.toLowerCase() === String(name).toLowerCase());
  if (online) index = online.index;
  if (index == null) {
    const mm = new RegExp('^' + escapeRegex(config.baseName) + '-(\\d+)$', 'i').exec(String(name));
    if (mm) index = Number(mm[1]);
  }
  if (index == null) throw new Error(`ماشین «${name}» با پیشوند ${config.baseName} پیدا نشد.`);
  const runs = await getRunsOrThrow(10);
  const active = runs.find((r) => ACTIVE_STATUSES.includes(r.status));
  if (!active || active.status !== 'in_progress') {
    throw new Error('اجرای فعالی برای خاموش کردن این ماشین وجود ندارد.');
  }
  if (await runIsLegacy(active.id)) {
    throw new Error(
      'این اجرا با ورک‌فلوی قدیمی شروع شده؛ خاموش کردن تکی بعد از یک ری‌استارت (یا اجرای بعدی با ورک‌فلوی جدید) فعال می‌شود. فعلاً از «خاموش کردن» کلی استفاده کن.'
    );
  }
  await setVariable(`${config.stopVariable}_${index}`, String(active.id));
  return {
    ok: true,
    message: `${name} در حال خاموش شدن تمیز است؛ بکاپ همان ماشین گرفته می‌شود و بقیه روشن می‌مانند.`,
  };
}

function persistRestartJob() {
  try {
    if (restartJob) fs.writeFileSync(RESTART_PATH, JSON.stringify(restartJob));
    else fs.rmSync(RESTART_PATH, { force: true });
  } catch {}
}

function endRestart() {
  restartJob = null;
  if (restartTimer) {
    clearInterval(restartTimer);
    restartTimer = null;
  }
  persistRestartJob();
}

function beginRestart(oldRunId) {
  restartJob = { oldRunId, startedAt: Date.now() };
  persistRestartJob();
  if (!restartTimer) restartTimer = setInterval(tickRestart, 5000);
}

let restartTickBusy = false;

async function tickRestart() {
  if (!restartJob) {
    endRestart();
    return;
  }
  if (restartTickBusy) return;
  restartTickBusy = true;
  try {
    const runs = await getRuns(10);
    const active = runs.find((r) => ACTIVE_STATUSES.includes(r.status));
    if (!active) {
      // old fleet finished (backup done, Tailscale logged out) — boot a fresh one
      await clearManualStop();
      await setStopFlag(0).catch(() => {});
      await syncRepoVariables();
      await dispatchWorkflow();
      endRestart();
      return;
    }
    if (active.id !== restartJob.oldRunId) {
      // a new run is already queued/starting
      await clearManualStop();
      endRestart();
      return;
    }
    // old run still in progress: if it ignored the stop flag for 3 minutes, cancel it
    if (active.status === 'in_progress' && Date.now() - restartJob.startedAt > 3 * 60 * 1000) {
      await ghApi('POST', `/repos/${config.repo}/actions/runs/${active.id}/cancel`).catch(() => {});
    }
    if (Date.now() - restartJob.startedAt > 15 * 60 * 1000) {
      endRestart();
    }
  } catch {
    // network/API hiccup — keep trying until the 15 minute cap
  } finally {
    restartTickBusy = false;
  }
}

// Resume an in-flight restart after the app itself was restarted.
function restoreRestartJob() {
  try {
    const j = JSON.parse(fs.readFileSync(RESTART_PATH, 'utf8'));
    if (j && j.oldRunId && Date.now() - j.startedAt < 15 * 60 * 1000) {
      restartJob = j;
      if (!restartTimer) restartTimer = setInterval(tickRestart, 5000);
      console.log('  ↻ یک ری‌استارت در جریان از قبل بازیابی شد');
    } else {
      fs.rmSync(RESTART_PATH, { force: true });
    }
  } catch {}
}

async function actionRestart() {
  const runs = await getRunsOrThrow(5);
  const active = runs.find((r) => ACTIVE_STATUSES.includes(r.status));
  if (!active) return actionStart();
  if (active.status !== 'in_progress') {
    await ghApi('POST', `/repos/${config.repo}/actions/runs/${active.id}/cancel`).catch(() => {});
    beginRestart(active.id);
    return { ok: true, restarting: true, message: 'ری‌استارت در جریان است…' };
  }
  let graceful = true;
  try {
    await setStopFlag(await stopValueFor(active.id));
  } catch {
    graceful = false;
  }
  if (!graceful) {
    await ghApi('POST', `/repos/${config.repo}/actions/runs/${active.id}/cancel`).catch(() => {});
  }
  // restart always goes back on: clear manual stop so the cron stays active too
  await clearManualStop();
  beginRestart(active.id);
  return {
    ok: true,
    restarting: true,
    graceful,
    message: 'ری‌استارت آغاز شد؛ ابتدا بکاپ گرفته می‌شود، سپس ماشین‌های جدید روشن می‌شوند.',
  };
}

async function actionSsh(name) {
  const ts = await getTailscaleMachines();
  if (!ts.online.length) throw new Error('سرور هنوز آنلاین نیست.');
  const target = name
    ? ts.online.find((m) => m.name.toLowerCase() === String(name).toLowerCase())
    : ts.online[0];
  if (!target) throw new Error('ماشین موردنظر آنلاین نیست.');
  const host = `${config.sshUser}@${target.ip}`;
  spawn(
    'cmd.exe',
    ['/c', 'start', '', 'cmd.exe', '/k', 'ssh', '-o', 'StrictHostKeyChecking=accept-new', host],
    { detached: true, stdio: 'ignore', windowsHide: false }
  ).unref();
  return { ok: true, command: `ssh ${host}` };
}

async function actionFork() {
  const tpl = String(config.templateRepo || '').trim();
  if (!/^[^/\s]+\/[^/\s]+$/.test(tpl)) throw new Error('آدرس ریپوی قالب نامعتبر است (owner/name).');
  let forked = null;
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      forked = await ghApi('POST', `/repos/${tpl}/forks`, {});
      break;
    } catch (e) {
      lastErr = e;
      const networky = /fetch failed|ECONN|ETIMEDOUT|TLS|socket|network|other side closed/i.test(e.message || '');
      if (networky && attempt < 3) {
        await new Promise((r) => setTimeout(r, attempt * 1200));
        continue;
      }
      break;
    }
  }
  if (!forked) throw friendlyError(lastErr || new Error('فورک ناموفق بود'));
  const fullName = forked?.full_name;
  if (!fullName) {
    throw new Error('فورک ساخته شد ولی نام ریپو برنگشت؛ چند لحظه صبر کن و آدرس فورک را دستی در «آدرس ریپو» بنویس.');
  }
  saveConfig({ ...config, repo: fullName });
  tokenCache = { value: '', at: 0 };
  identityCache = { login: '', at: 0 };
  // Forks keep GitHub Actions disabled by default — turn it on right away so
  // the next "start" works without a manual trip to the Actions tab.
  let enabled = false;
  try {
    await enableActionsFor(fullName);
    enabled = true;
  } catch {}
  return {
    ok: true,
    repo: fullName,
    message: enabled
      ? `فورک ساخته شد و اکشن‌هایش فعال شد: ${fullName}`
      : `فورک ساخته شد: ${fullName} — اگر در گیت‌هاب ورک‌فلو غیرفعال بود دکمه «🔓 فعال‌سازی اکشن‌ها» را بزن.`,
  };
}

// ----------------------------------------------------------------- server ---

function sendJson(res, obj, status = 200) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendFile(res, file, type) {
  try {
    const data = fs.readFileSync(file);
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    res.end(data);
  } catch {
    res.writeHead(404);
    res.end('Not found');
  }
}

function readJson(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > 1024 * 1024) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

// Deduplicate concurrent /api/state calls (multiple tabs / slow GitHub calls).
let stateInFlight = null;
function getStateCached() {
  if (!stateInFlight) {
    stateInFlight = buildState().finally(() => {
      stateInFlight = null;
    });
  }
  return stateInFlight;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname;

    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      return sendFile(res, path.join(PUBLIC_DIR, 'index.html'), 'text/html; charset=utf-8');
    }
    if (req.method === 'GET' && p === '/api/state') {
      return sendJson(res, await getStateCached());
    }
    if (req.method === 'POST' && p === '/api/start') {
      return sendJson(res, await serialize(() => actionStart()));
    }
    if (req.method === 'POST' && p === '/api/stop') {
      return sendJson(res, await serialize(() => actionStop()));
    }
    if (req.method === 'POST' && p === '/api/stop-machine') {
      const body = await readJson(req);
      return sendJson(res, await serialize(() => actionStopMachine(body.name)));
    }
    if (req.method === 'POST' && p === '/api/restart') {
      return sendJson(res, await serialize(() => actionRestart()));
    }
    if (req.method === 'POST' && p === '/api/ssh') {
      const body = await readJson(req);
      return sendJson(res, await actionSsh(body.name));
    }
    if (req.method === 'POST' && p === '/api/fork') {
      return sendJson(res, await serialize(() => actionFork()));
    }
    if (req.method === 'POST' && p === '/api/enable-actions') {
      return sendJson(res, await serialize(() => actionEnableActions()));
    }
    if (req.method === 'GET' && p === '/api/secrets') {
      return sendJson(res, { ok: true, secrets: await listSecrets() });
    }
    if (req.method === 'POST' && p === '/api/secrets') {
      const body = await readJson(req);
      await setSecret(String(body.name || ''), body.value ?? '');
      return sendJson(res, { ok: true, secrets: await listSecrets() });
    }
    if (req.method === 'POST' && p === '/api/secrets/delete') {
      const body = await readJson(req);
      await deleteSecret(String(body.name || ''));
      return sendJson(res, { ok: true, secrets: await listSecrets() });
    }
    if (req.method === 'POST' && p === '/api/config') {
      const body = await readJson(req);
      const allowed = {};
      for (const k of [
        'account',
        'repo',
        'templateRepo',
        'workflow',
        'branch',
        'baseName',
        'machineCount',
        'projectRepo',
        'sshUser',
        'password',
        'stopVariable',
        'timeoutMinutes',
      ]) {
        if (body[k] !== undefined) allowed[k] = body[k];
      }
      if (body.ports) {
        allowed.ports = {
          router: Number(body.ports.router) || DEFAULT_CONFIG.ports.router,
        };
      }
      if (allowed.repo !== undefined && !isValidRepo(allowed.repo)) {
        throw new Error('آدرس ریپو نامعتبر است؛ باید به شکل owner/name باشد (مثل username/github-cloud-machine).');
      }
      if (allowed.templateRepo !== undefined && !isValidRepo(allowed.templateRepo)) {
        throw new Error('آدرس ریپوی قالب نامعتبر است؛ باید به شکل owner/name باشد (مثل owner/github-cloud-machine).');
      }
      if (allowed.projectRepo !== undefined && allowed.projectRepo && !/^([^/\s]+\/[^/\s]+|https?:\/\/\S+|git@\S+)$/.test(String(allowed.projectRepo).trim())) {
        throw new Error('آدرس ریپوی پروژه نامعتبر است؛ مثل owner/repo یا https://github.com/owner/repo');
      }
      saveConfig({ ...config, ...allowed });
      tokenCache = { value: '', at: 0 };
      identityCache = { login: '', at: 0 };
      // best-effort: keep repo variables aligned with the config
      syncRepoVariables().catch(() => {});
      return sendJson(res, await buildState());
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  } catch (e) {
    sendJson(res, { ok: false, error: friendlyError(e).message }, 500);
  }
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.log(`سرور از قبل روی http://${HOST}:${PORT} در حال اجراست.`);
    process.exit(0);
  }
  console.error(e);
  process.exit(1);
});

restoreRestartJob();

server.listen(PORT, HOST, () => {
  console.log(`\n  ✅ اپ سرور ابری آماده است:  http://${HOST}:${PORT}`);
  console.log(`     پروفایل: ${PROFILE || '(پیش‌فرض)'}  |  config: ${path.basename(CONFIG_PATH)}\n`);
  console.log('  (این پنجره را باز نگه دار؛ برای خاموش کردن اپ Ctrl+C)\n');
  if (!NO_OPEN) {
    try {
      spawn('cmd.exe', ['/c', 'start', '', `http://${HOST}:${PORT}`], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      })
        .on('error', () => {})
        .unref();
    } catch {}
  }
});
