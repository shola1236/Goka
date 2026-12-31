import 'dotenv/config';
import fs from 'fs';
import http from 'http';
import crypto from 'crypto';
import Steel from 'steel-sdk';
import puppeteer from 'puppeteer-core';
import cfg from './automation.config.js';

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const DIGITS = '0123456789';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let usernameSeq = 0;

const runtimeStatus = {
  startedAt: Date.now(),
  activeWorker: 0,
  lastPingAt: null,
  lastPingStatus: null,
  hitsCount: 0,
};

function startKeepAliveServer() {
  const server = http.createServer((req, res) => {
    if (req.url === '/health' || req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ...runtimeStatus }));
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });

  server.listen(cfg.port, '0.0.0.0', () => {
    console.log(`Keep-alive server listening on :${cfg.port}`);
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

  // Keep total length <= 20 and always preserve suffix + tag for uniqueness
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
  } else if (fs.existsSync(cfg.inputFile)) {
    raw = fs.readFileSync(cfg.inputFile, 'utf-8');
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
    console.log(`Auto-generated ${auto.length} candidate codes.`);
    return auto;
  }
  return [];
}

function loadState() {
  if (!fs.existsSync(cfg.stateFile)) return { done: {}, hits: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(cfg.stateFile, 'utf-8'));
    return { done: parsed.done || {}, hits: parsed.hits || [] };
  } catch {
    return { done: {}, hits: [] };
  }
}

function saveState(state) {
  const tmp = `${cfg.stateFile}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, cfg.stateFile);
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
  console.log(`\n=== Worker ${workerNum}/${cfg.workerCount} (${codes.length} codes) ===`);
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
        runtimeStatus.hitsCount = state.hits.length;
      }
      saveState(state);

      console.log(`[W${workerNum} ${i + 1}/${codes.length}] ${code} -> ${outcome.outcome} | match=${isMatch}`);

      if (isMatch) {
        foundMatch = true;
        console.log(`[HIT] email=${creds.email} | user=${creds.username} | code=${code}`);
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
    console.log(`=== Worker ${workerNum} closed ===`);
  }

  return foundMatch;
}

async function main() {
  if (!process.env.STEEL_API_KEY) {
    console.error('Missing STEEL_API_KEY');
    process.exit(1);
  }

  const stopKeepAlive = startKeepAliveServer();

  try {
    const state = loadState();
    runtimeStatus.hitsCount = state.hits.length;
    const allCodes = await loadCodes(state);
    const pending = allCodes.filter((c) => !state.done[c]);

    if (!pending.length) {
      console.log('No pending promo codes to test.');
      return;
    }

    const chunks = splitIntoChunks(pending, cfg.workerCount);
    const client = new Steel({ steelAPIKey: process.env.STEEL_API_KEY });

    for (let i = 0; i < chunks.length; i++) {
      const matched = await runSingleWorker(client, i + 1, chunks[i], state);
      if (matched && cfg.stopOnFirstMatch) {
        console.log('Match found; stopping remaining workers.');
        break;
      }
    }

    saveState(state);
    console.log('Done. Hits:', state.hits);
  } finally {
    runtimeStatus.activeWorker = 0;
    stopKeepAlive();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
