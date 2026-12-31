export default {
  targetUrl: 'https://goka.ng/en/join',
  allowedHosts: ['goka.ng', 'www.goka.ng'],
  successPathRegex: /\/(account|dashboard|profile|welcome|deposit)/i,

  inputFile: 'links.txt',
  stateFile: 'checked_state.json',

  defaultPassword: process.env.REG_PASSWORD || 'Fade2008',

  // Auto-generate 6-char codes when links.txt / LINKS_URL are absent
  autoGenerateCount: 240,
  codeCharset: 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789',
  matchShape: true,

  // Keep-alive HTTP server + self-ping
  port: Number(process.env.PORT || 3000),
  primaryUrl: process.env.PRIMARY_URL || process.env.RENDER_EXTERNAL_URL || '',
  pingIntervalMs: Number(process.env.PING_INTERVAL_MS || 4 * 60 * 1000),

  workerCount: 8,
  codeRegex: /\b[A-Z0-9]{6}\b/i,
  delayMs: 1200,
  timeoutMs: 25000,
  submitTimeoutMs: 5000,
  stopOnFirstMatch: true,
  submitEnabled: true,

  selectors: {
    username: '#auth-username',
    email: '#auth-email',
    password: '#auth-password',
    repeat: '#auth-repeat',
    revealPromoBtn: 'button.p-auth__more',
    promoInput: '#auth-promoCode',
    terms: '#auth-terms',
    submitBtn: 'button[type="submit"].k-btn--primary',
  },

  invalidKeywords: [
    'invalid promo',
    'promo code is invalid',
    'promo not found',
    'expired',
    'already used',
    'incorrect code',
  ],

  blockAds: true,
  useProxy: false,
};
