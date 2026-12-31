import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import http from 'http';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import Steel from 'steel-sdk';
import puppeteer from 'puppeteer-core';
import cfg from './automation.config.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const DIGITS = '0123456789';
const MAX_LOGS = 150;
const liveLogs = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let usernameSeq = 0;

const runtimeStatus = {
  startedAt: Date.now(),
  activeWorker: 0,
  totalWorkers: cfg.workerCount,
  checkedCount: 0,
  totalQueued: 0,
  lastCode: '-',
  lastOutcome: '-',
  lastPingAt: null,
  lastPingStatus: null,
  hits: [],
};

function pushLog(msg, level = 'info') {
  const entry = { ts: Date.now(), level, msg };
  liveLogs.push(entry);
  if (liveLogs.length > MAX_LOGS) liveLogs.shift();

  if (level === 'error') console.error(msg);
  else console.log(msg);
}

function startKeepAliveServer() {
  const dashboardPath = path.join(__dirname, 'dashboard.html');
  const hasDashboard = fs.existsSync(dashboardPath);
  pushLog(`Dashboard check: ${dashboardPath} (exists=${hasDashboard})`);

  const server = http.createServer((req, res) => {
    const rawUrl = req.url || '/';
    const parsedPath = rawUrl.split('?')[0];
    const cleanPath = parsedPath.length > 1 ? parsedPath.replace(/\/+$/, '') : parsedPath;

    if (cleanPath === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, activeWorker: runtimeStatus.activeWorker }));
      return;
    }

    if (cleanPath === '/api/status') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ...runtimeStatus, logs: liveLogs }));
      return;
    }

    if (cleanPath === '/debug') {
      let rootFiles = [];
      try {
        rootFiles = fs.readdirSync(__dirname);
      } catch (err) {
        rootFiles = [`ERR:${err.message}`];
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ cwd: process.cwd(), dir: __dirname, rootFiles }));
      return;
    }

    if (cleanPath === '/' || cleanPath === '/dashboard') {
      if (!fs.existsSync(dashboardPath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(`dashboard.html missing at ${dashboardPath}`);
        return;
      }
      const html = fs.readFileSync(dashboardPath, 'utf-8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(`Not found: ${cleanPath}`);
  });

  server.on('error', (err) => {
    pushLog(`HTTP server error: ${err.message}`, 'error');
  });

  server.listen(cfg.port, '0.0.0.0', () => {
    pushLog(`Server listening on 0.0.0.0:${cfg.port}`);
  });

  const pingTarget = cfg.primaryUrl
    ? `${cfg.primaryUrl.replace(/\/+$/, '')}/health`
    : `http://127.0.0.1:${cfg.port}/health`;

  const timer = setInterval(async () => {
    try {
      const r = await fetch(pingTarget, { signal: AbortSignal.timeout(8000) });
      runtimeStatus.lastPingAt = Date.now();
      runtimeStatus.lastPingStatus = r.status;
    } catch (err) {
      runtimeStatus.lastPingAt = Date.now();
      runtimeStatus.lastPingStatus = `ERR:${err.message}`;
    }
  }, cfg.pingIntervalMs);

  timer.unref();
  return () => {
    clearInterval(timer);
    server.close();
  };
}

function getHost(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function buildCredentials(tag) {
  usernameSeq += 1;
  const suffix = `${usernameSeq.toString(36)}${crypto.randomBytes(3).toString('hex')}`;
  const cleanTag = String(tag).replace(/[^a-zA-Z0-9]/g, '').slice(-6);
  const rawBase = (process.env.REG_USERNAME || 'shola').replace(/[^a-zA-Z0-9]/g, '');

  const reservedLen = cleanTag.length + suffix.length;
  const maxBaseLen = Math.max(3, 20 - reservedLen);
  const base = rawBase.slice(0, maxBaseLen) || 'user';
  const username = `${base}${cleanTag}${suffix}`.toLowerCase();

  const baseEmail = process.env.REG_EMAIL || '';
  const emailTag = `${cleanTag}_${suffix}`;
  const email = baseEmail
    ? baseEmail.replace('@', `+${emailTag}@`)
    : `shola_${emailTag}@example.com`;

  return { username, email, password: cfg.defaultPassword };
}

function randomCodeFromShape() {
  if (cfg.matchShape) {
    const pick = (pool) => pool[crypto.randomInt(pool.length)];
    return (
      pick(DIGITS) +
      pick(LETTERS) +
      pick(LETTERS) +
      pick(DIGITS) +
      pick(LETTERS) +
      pick(DIGITS)
    );
  }
  let out = '';
  for (let i = 0; i < 6; i++) {
    out += cfg.codeCharset[crypto.randomInt(cfg.codeCharset.length)];
  }
  return out;
}

function generateCodes(count, state) {
  const generated = [];
  const seen = new Set(Object.keys(state.done));
  let guard = 0;

  while (generated.length < count && guard < count * 25) {
    guard++;
    const code = randomCodeFromShape();
    if (!seen.has(code)) {
      seen.add(code);
      generated.push(code);
    }
  }
  return generated;
}

async function loadCodes(state) {
  let raw = '';
  if (process.env.LINKS_URL) {
    const res = await fetch(process.env.LINKS_URL);
    if (!res.ok) throw new Error(`LINKS_URL fetch failed: ${res.status}`);
    raw = await res.text();
  } else {
    const inputPath = path.join(__dirname, cfg.inputFile);
    if (fs.existsSync(inputPath)) {
      raw = fs.readFileSync(inputPath, 'utf-8');
    }
  }

  const seen = new Set();
  const codes = [];
  for (const line of raw.split(/\r?\n/)) {
    const match = line.trim().toUpperCase().match(cfg.codeRegex);
    if (match && !seen.has(match[0])) {
      seen.add(match[0]);
      codes.push(match[0]);
    }
  }

  if (codes.length > 0) return codes;
  if (cfg.autoGenerateCount > 0) {
    const auto = generateCodes(cfg.autoGenerateCount, state);
    pushLog(`Auto-generated ${auto.length} candidate codes.`);
    return auto;
  }
  return [];
}

function loadState() {
  const statePath = path.join(__dirname, cfg.stateFile);
  if (!fs.existsSync(statePath)) return { done: {}, hits: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf-8'));
    return { done: parsed.done || {}, hits: parsed.hits || [] };
  } catch {
    return { done: {}, hits: [] };
  }
}

function saveState(state) {
  const statePath = path.join(__dirname, cfg.stateFile);
  const tmp = `${statePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, statePath);
}

function splitIntoChunks(items, parts) {
  const chunks = [];
  const size = Math.ceil(items.length / parts);
  for (let i = 0; i < parts; i++) {
    const slice = items.slice(i * size, (i + 1) * size);
    if (slice.length) chunks.push(slice);
  }
  return chunks;
}

async function notifyHit(payload) {
  if (!process.env.WEBHOOK_URL) return;
  await fetch(process.env.WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  }).catch(() => {});
}

async function clearFormInputs(page) {
  await page.evaluate((selectors) => {
    const setNativeValue = (el, value) => {
      if (!el) return;
      const proto =
        el.tagName === 'TEXTAREA'
          ? window.HTMLTextAreaElement.prototype
          : window.HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      if (desc?.set) desc.set.call(el, value);
      else el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.dispatchEvent(new Event('blur', { bubbles: true }));
    };

    for (const sel of [
      selectors.username,
      selectors.email,
      selectors.password,
      selectors.repeat,
      selectors.promoInput,
    ]) {
      setNativeValue(document.querySelector(sel), '');
    }

    const terms = document.querySelector(selectors.terms);
    if (terms?.checked) terms.click();
  }, cfg.selectors);
}

async function fillRegistrationFields(page, creds) {
  await clearFormInputs(page);

  const values = [
    [cfg.selectors.username, creds.username],
    [cfg.selectors.email, creds.email],
    [cfg.selectors.password, creds.password],
    [cfg.selectors.repeat, creds.password],
  ];

  for (const [sel, val] of values) {
    await page.waitForSelector(sel, { timeout: 10000 });
    await page.click(sel, { clickCount: 3 });
    await page.keyboard.press('Backspace');
    await page.type(sel, val, { delay: 20 });
  }

  const promoVisible = await page
    .$eval(cfg.selectors.promoInput, (el) => el.offsetParent !== null)
    .catch(() => false);

  if (!promoVisible) {
    const btn = await page.$(cfg.selectors.revealPromoBtn);
    if (btn) {
      await btn.click();
      await page.waitForSelector(cfg.selectors.promoInput, { visible: true, timeout: 10000 });
    }
  }

  const terms = await page.$(cfg.selectors.terms);
  if (terms) {
    const checked = await page.$eval(cfg.selectors.terms, (el) => el.checked);
    if (!checked) await terms.click();
  }
}

async function waitForSubmitOutcome(page, getResponses, timeoutMs) {
  const start = Date.now();
  const startHost = getHost(page.url());

  while (Date.now() - start < timeoutMs) {
    const currentUrl = page.url();
    const currentHost = getHost(currentUrl);
    const responses = getResponses();

    if (currentHost && !cfg.allowedHosts.includes(currentHost)) {
      return { outcome: 'domain_changed', url: currentUrl, responses };
    }

    const registeredRes = responses.find(
      (r) =>
        r.status >= 200 &&
        r.status < 300 &&
        /(registered|created|success|token|user_id|authenticated)/i.test(r.body)
    );
    if (registeredRes) {
      return { outcome: 'registered', url: currentUrl, responses };
    }

    if (currentHost === startHost && cfg.successPathRegex.test(new URL(currentUrl).pathname)) {
      return { outcome: 'registered', url: currentUrl, responses };
    }

    if (responses.some((r) => r.status >= 400)) {
      return { outcome: 'rejected', url: currentUrl, responses };
    }

    await sleep(250);
  }

  return { outcome: 'timeout_5s', url: page.url(), responses: getResponses() };
}

async function openWorkerSession(client) {
  const session = await client.sessions.create({
    blockAds: cfg.blockAds,
    ...(cfg.useProxy ? { useProxy: true } : {}),
  });

  const browser = await puppeteer.connect({
    browserWSEndpoint: `${session.websocketUrl}&apiKey=${process.env.STEEL_API_KEY}`,
  });

  const page = await browser.newPage();
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    const type = req.resourceType();
    if (type === 'media' || type === 'font' || type === 'image') req.abort();
    else req.continue();
  });

  let responses = [];
  page.on('response', async (res) => {
    const url = res.url().toLowerCase();
    if (
      url.includes('join') ||
      url.includes('register') ||
      url.includes('signup') ||
      url.includes('auth') ||
      url.includes('promo') ||
      url.includes('referral')
    ) {
      try {
        const text = await res.text();
        responses.push({ status: res.status(), url: res.url(), body: text.slice(0, 400) });
      } catch {}
    }
  });

  return {
    session,
    browser,
    page,
    resetResponses: () => {
      responses = [];
    },
    getResponses: () => responses,
  };
}

async function closeWorkerSession(client, worker) {
  if (!worker) return;
  try { await worker.browser.disconnect(); } catch {}
  try { await client.sessions.release(worker.session.id); } catch {}
}

async function runSingleWorker(client, workerNum, codes, state) {
  runtimeStatus.activeWorker = workerNum;
  pushLog(`Worker ${workerNum}/${cfg.workerCount} started (${codes.length} codes)`);
  const worker = await openWorkerSession(client);
  let foundMatch = false;

  try {
    let creds = buildCredentials(`w${workerNum}i0`);
    await worker.page.goto(cfg.targetUrl, { waitUntil: 'domcontentloaded', timeout: cfg.timeoutMs });
    await sleep(1000);
    await fillRegistrationFields(worker.page, creds);

    for (let i = 0; i < codes.length; i++) {
      const code = codes[i];
      worker.resetResponses();

      await worker.page.waitForSelector(cfg.selectors.promoInput, { timeout: 10000 });
      await worker.page.click(cfg.selectors.promoInput, { clickCount: 3 });
      await worker.page.keyboard.press('Backspace');
      await worker.page.type(cfg.selectors.promoInput, code, { delay: 20 });

      if (cfg.submitEnabled) {
        await worker.page.click(cfg.selectors.submitBtn);
      } else {
        await worker.page.evaluate((sel) => document.querySelector(sel)?.blur(), cfg.selectors.promoInput);
      }

      const outcome = cfg.submitEnabled
        ? await waitForSubmitOutcome(worker.page, worker.getResponses, cfg.submitTimeoutMs)
        : { outcome: 'dry_run', url: worker.page.url(), responses: worker.getResponses() };

      const formText = await worker.page.evaluate(() => document.body.innerText.toLowerCase());
      const hitInvalid = cfg.invalidKeywords.some((k) => formText.includes(k));
      const combinedResp = outcome.responses.map((r) => r.body.toLowerCase()).join(' ');
      const promoRejected =
        /promo[^a-z0-9]{0,20}(invalid|expired|not found|error)/i.test(combinedResp) || hitInvalid;

      const isMatch = cfg.submitEnabled && outcome.outcome === 'registered' && !promoRejected;

      state.done[code] = {
        isMatch,
        consumed: isMatch,
        email: isMatch ? creds.email : undefined,
        outcome: outcome.outcome,
        worker: workerNum,
        ts: Date.now(),
      };

      if (isMatch) {
        state.hits.push({
          code,
          email: creds.email,
          username: creds.username,
          worker: workerNum,
          ts: Date.now(),
        });
        runtimeStatus.hits = state.hits;
      }
      saveState(state);

      runtimeStatus.checkedCount += 1;
      runtimeStatus.lastCode = code;
      runtimeStatus.lastOutcome = outcome.outcome;
      pushLog(`[W${workerNum} ${i + 1}/${codes.length}] ${code} -> ${outcome.outcome} | match=${isMatch}`);

      if (isMatch) {
        foundMatch = true;
        pushLog(`[HIT] email=${creds.email} | user=${creds.username} | code=${code}`, 'hit');
        await notifyHit({
          email: creds.email,
          username: creds.username,
          code,
          worker: workerNum,
          url: outcome.url,
        });
        if (cfg.stopOnFirstMatch) break;
      }

      if (outcome.outcome !== 'registered' || worker.page.url() !== cfg.targetUrl) {
        if (outcome.outcome === 'domain_changed' || worker.page.url() !== cfg.targetUrl) {
          await worker.page.goto(cfg.targetUrl, { waitUntil: 'domcontentloaded', timeout: cfg.timeoutMs });
          await sleep(1000);
        }
        creds = buildCredentials(`w${workerNum}i${i + 1}`);
        await fillRegistrationFields(worker.page, creds);
      }

      await sleep(cfg.delayMs);
    }
  } finally {
    await closeWorkerSession(client, worker);
    pushLog(`Worker ${workerNum} closed`);
  }

  return foundMatch;
}

async function main() {
  if (!process.env.STEEL_API_KEY) {
    pushLog('Missing STEEL_API_KEY', 'error');
    process.exit(1);
  }

  const stopKeepAlive = startKeepAliveServer();

  try {
    const state = loadState();
    runtimeStatus.hits = state.hits;
    const allCodes = await loadCodes(state);
    const pending = allCodes.filter((c) => !state.done[c]);
    runtimeStatus.totalQueued = pending.length;

    if (!pending.length) {
      pushLog('No pending promo codes to test.');
      return;
    }

    const chunks = splitIntoChunks(pending, cfg.workerCount);
    const client = new Steel({ steelAPIKey: process.env.STEEL_API_KEY });

    for (let i = 0; i < chunks.length; i++) {
      const matched = await runSingleWorker(client, i + 1, chunks[i], state);
      if (matched && cfg.stopOnFirstMatch) {
        pushLog('Match found; stopping remaining workers.');
        break;
      }
    }

    saveState(state);
    pushLog(`Done. Hits: ${state.hits.length}`);
  } finally {
    runtimeStatus.activeWorker = 0;
    stopKeepAlive();
  }
}

main().catch((err) => {
  pushLog(err.stack || err.message || String(err), 'error');
  process.exit(1);
});
