const crypto = require("node:crypto");
const http = require("node:http");
const https = require("node:https");
const fs = require("node:fs/promises");
const path = require("node:path");
const { URL } = require("node:url");
const zlib = require("node:zlib");

const accounts = require("./lib/accounts.js");
// Named `mailer`, not `email`: handleAccounts and handleSessions both bind `email` to an address,
// which shadowed the module and made every call on it a TypeError inside those handlers.
const mailer = require("./lib/email.js");
const productEvents = require("./lib/events.js");
const apns = require("./lib/apns.js");
const snow = require("./lib/snow.js");
const snowNotices = require("./lib/snow-notices.js");
const appStoreNotifications = require("./lib/app-store-notifications.js");
const cityRegistry = require("./public/cities.js");

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "127.0.0.1";
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, "public");
// Overridable so test/accounts.test.js can stand a real server up against a throwaway directory
// instead of writing accounts and sessions into the working copy. Unset everywhere else.
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, "data");
const DATABASE_URL = process.env.DATABASE_URL || "";
const ISSUE_REPORT_ADMIN_TOKEN = process.env.ISSUE_REPORT_ADMIN_TOKEN || "";
const SUBSCRIPTIONS_FILE = path.join(DATA_DIR, "subscriptions.json");
const PUSH_SUBSCRIPTIONS_FILE = path.join(DATA_DIR, "push-subscriptions.json");
const REMINDER_PLANS_FILE = path.join(DATA_DIR, "reminder-plans.json");
const ISSUE_REPORTS_FILE = path.join(DATA_DIR, "issue-reports.json");
const ACCOUNTS_FILE = path.join(DATA_DIR, "accounts.json");
const SESSIONS_FILE = path.join(DATA_DIR, "sessions.json");
const EMAIL_TOKENS_FILE = path.join(DATA_DIR, "email-tokens.json");
const SIGN_IN_ATTEMPTS_FILE = path.join(DATA_DIR, "sign-in-attempts.json");
const EVENT_COUNTS_FILE = path.join(DATA_DIR, "event-counts.json");
const SNOW_EMERGENCIES_FILE = path.join(DATA_DIR, "snow-emergencies.json");
const SNOW_NOTICES_FILE = path.join(DATA_DIR, "snow-notices.json");
const SNOW_INVENTORY_FILE = path.join(PUBLIC_DIR, "minneapolis-snow.json");
// Where a message goes when no provider is configured. Not a test fixture: it is how the whole
// verification and reset flow is exercised locally, by opening the link out of the file.
const EMAIL_OUTBOX_FILE = path.join(DATA_DIR, "outbox.json");
const DENVER_API_BASE = "https://www.denvergov.org/api/";
const REMINDER_DISPATCH_INTERVAL_MS = 60 * 1000;
const COLLECTION_KEYS = {
  subscriptions: "subscriptions",
  pushSubscriptions: "push-subscriptions",
  reminderPlans: "reminder-plans",
  issueReports: "issue-reports",
  accounts: "accounts",
  sessions: "sessions",
  emailTokens: "email-tokens",
  signInAttempts: "sign-in-attempts",
  eventCounts: "event-counts",
  snowEmergencies: "snow-emergencies",
  snowNotices: "snow-notices"
};

const MIME_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8"
};

let databasePool = null;
let databaseSchemaReady = false;
let databaseEnabled = Boolean(DATABASE_URL);
let storageBackend = databaseEnabled ? "database" : "file";

// A session cookie will not travel on a wildcard origin, and it must not: the CORS spec makes
// Access-Control-Allow-Origin: * and Allow-Credentials mutually exclusive precisely so that a
// public API cannot be talked into acting as a logged-in user. The map's read-only endpoints stay
// open to anyone, and a request from an origin we actually run on gets that origin echoed with
// credentials allowed instead. An origin on this list can act as a signed-in user from the
// browser, so only origins this app is actually served from belong on it.
//
// These three are the ones that ship with the source. Anything else — a real domain, a staging
// deploy — is added through the environment rather than by editing this file, because the failure
// mode of forgetting is silent: sign-in simply stops working on the new host, with the API happily
// answering `*` to every request and the cookie never travelling. Once the Render subdomain is
// retired for good, drop it from here.
const BUILT_IN_CREDENTIALED_ORIGINS = [
  "https://denver-curb-alerts-2.onrender.com",
  "http://localhost:3000",
  "http://127.0.0.1:3000"
];

// An origin is a scheme, a host and a port and nothing else. Anything carrying a path, a query or
// a fragment is a URL somebody pasted, and it would never match the Origin header a browser sends,
// so it is rejected loudly at boot rather than quietly never matching at request time.
function normalizeOrigin(value) {
  const raw = String(value || "").trim().replace(/\/+$/, "");

  if (!raw) {
    return "";
  }

  let parsed = null;
  try {
    parsed = new URL(raw);
  } catch {
    return "";
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return "";
  }

  if (parsed.pathname !== "/" || parsed.search || parsed.hash || parsed.username || parsed.password) {
    return "";
  }

  return parsed.origin.toLowerCase();
}

// CREDENTIALED_ORIGINS takes a comma-separated list; APP_ORIGIN is read as well, since an origin
// trusted to receive an emailed reset link is by definition one the app is served from, and making
// someone set the same hostname twice is how one of the two ends up stale. Configured origins come
// first so that resolveReturnOrigin's last-resort fallback lands on the real domain rather than the
// Render subdomain.
function buildCredentialedOrigins(env = process.env) {
  const candidates = [
    ...String(env.CREDENTIALED_ORIGINS || "").split(","),
    env.APP_ORIGIN
  ];

  const origins = new Set();

  for (const candidate of candidates) {
    const normalized = normalizeOrigin(candidate);

    if (normalized) {
      origins.add(normalized);
    } else if (String(candidate || "").trim()) {
      console.warn(`Ignoring unusable credentialed origin: ${String(candidate).trim()}`);
    }
  }

  for (const builtIn of BUILT_IN_CREDENTIALED_ORIGINS) {
    origins.add(builtIn);
  }

  return origins;
}

const CREDENTIALED_ORIGINS = buildCredentialedOrigins();

function setApiCorsHeaders(request, response) {
  const origin = String(request.headers.origin || "").toLowerCase();

  if (origin && CREDENTIALED_ORIGINS.has(origin)) {
    response.setHeader("Access-Control-Allow-Origin", origin);
    response.setHeader("Access-Control-Allow-Credentials", "true");
    response.setHeader("Vary", "Origin");
  } else {
    response.setHeader("Access-Control-Allow-Origin", "*");
  }

  response.setHeader("Access-Control-Allow-Methods", "GET,POST,DELETE,OPTIONS");
  response.setHeader("Access-Control-Allow-Headers", "Authorization,Content-Type");
}

function sendJson(response, statusCode, payload) {
  response.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(payload, null, 2));
}

// Reads that return other people's data. The token is optional in the environment and absent by
// default, which means these listings are closed unless an operator deliberately opens them.
function hasAdminAccess(request) {
  if (!ISSUE_REPORT_ADMIN_TOKEN) {
    return false;
  }

  const authorization = request.headers.authorization || "";
  return authorization === `Bearer ${ISSUE_REPORT_ADMIN_TOKEN}`;
}

function hasIssueReportAdminAccess(request) {
  return hasAdminAccess(request);
}

function sendText(response, statusCode, text) {
  response.writeHead(statusCode, { "Content-Type": "text/plain; charset=utf-8" });
  response.end(text);
}

async function ensureJsonFile(filePath) {
  try {
    await fs.access(filePath);
  } catch {
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(filePath, "[]\n", "utf8");
  }
}

async function ensureDataFiles() {
  await Promise.all([
    ensureJsonFile(SUBSCRIPTIONS_FILE),
    ensureJsonFile(PUSH_SUBSCRIPTIONS_FILE),
    ensureJsonFile(REMINDER_PLANS_FILE),
    ensureJsonFile(ISSUE_REPORTS_FILE),
    ensureJsonFile(ACCOUNTS_FILE),
    ensureJsonFile(SESSIONS_FILE),
    ensureJsonFile(EMAIL_TOKENS_FILE),
    ensureJsonFile(SIGN_IN_ATTEMPTS_FILE),
    ensureJsonFile(EVENT_COUNTS_FILE),
    ensureJsonFile(SNOW_EMERGENCIES_FILE),
    ensureJsonFile(SNOW_NOTICES_FILE)
  ]);
}

function isDatabaseConfigured() {
  return databaseEnabled;
}

function getPgLibrary() {
  try {
    return require("pg");
  } catch {
    return null;
  }
}

function getDatabasePool() {
  if (!isDatabaseConfigured()) {
    return null;
  }

  if (!databasePool) {
    const pg = getPgLibrary();
    if (!pg) {
      throw new Error("DATABASE_URL is set, but the pg package is not installed.");
    }

    databasePool = new pg.Pool({
      connectionString: DATABASE_URL
    });
  }

  return databasePool;
}

async function ensureDatabaseSchema() {
  if (!isDatabaseConfigured() || databaseSchemaReady) {
    return;
  }

  const pool = getDatabasePool();
  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_collections (
      name TEXT PRIMARY KEY,
      items JSONB NOT NULL DEFAULT '[]'::jsonb,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await Promise.all(
    Object.values(COLLECTION_KEYS).map((name) =>
      pool.query(
        `
          INSERT INTO app_collections (name, items)
          VALUES ($1, '[]'::jsonb)
          ON CONFLICT (name) DO NOTHING
        `,
        [name]
      )
    )
  );

  databaseSchemaReady = true;
}

async function readCollectionFromFile(filePath) {
  await ensureJsonFile(filePath);
  const raw = await fs.readFile(filePath, "utf8");
  return JSON.parse(raw);
}

async function writeCollectionToFile(filePath, items) {
  await fs.writeFile(filePath, `${JSON.stringify(items, null, 2)}\n`, "utf8");
}

async function readCollectionFromDatabase(name) {
  await ensureDatabaseSchema();
  const pool = getDatabasePool();
  const result = await pool.query("SELECT items FROM app_collections WHERE name = $1", [name]);

  if (!result.rows[0]) {
    return [];
  }

  return Array.isArray(result.rows[0].items) ? result.rows[0].items : [];
}

async function writeCollectionToDatabase(name, items) {
  await ensureDatabaseSchema();
  const pool = getDatabasePool();
  await pool.query(
    `
      INSERT INTO app_collections (name, items, updated_at)
      VALUES ($1, $2::jsonb, NOW())
      ON CONFLICT (name)
      DO UPDATE SET
        items = EXCLUDED.items,
        updated_at = NOW()
    `,
    [name, JSON.stringify(items)]
  );
}

async function maybeMigrateFileCollectionToDatabase(name, filePath) {
  const existingItems = await readCollectionFromDatabase(name);
  if (existingItems.length > 0) {
    return;
  }

  const fileItems = await readCollectionFromFile(filePath);
  if (fileItems.length === 0) {
    return;
  }

  await writeCollectionToDatabase(name, fileItems);
}

// Accounts created before the billing fields existed carry the unentitled default shape. Nothing
// gates on entitlement today, so this no longer rescues anyone from a locked library — it is kept
// so that the collection stays uniform, and so the population is already expressing a trial when a
// purchase path arrives. Idempotent, and keyed on the absence of both a trial and a processor
// customer so it can never top up someone who has already been through it.
async function backfillAccountTrials() {
  const records = await readAccounts();
  const now = new Date();
  let changed = false;

  const next = records.map((account) => {
    const existing = account.billing || {};
    if (existing.trialStartedAt || existing.providerCustomerId || existing.status !== "none") {
      return account;
    }

    changed = true;
    return { ...account, billing: accounts.buildTrialBilling(now, accounts.TRIAL_DAYS) };
  });

  if (changed) {
    await writeAccounts(next);
    console.log(`Opened a ${accounts.TRIAL_DAYS}-day trial for accounts created before billing existed.`);
  }
}

async function initStorage() {
  if (!isDatabaseConfigured()) {
    await ensureDataFiles();
    storageBackend = "file";
    await backfillAccountTrials();
    return;
  }

  try {
    await ensureDatabaseSchema();
    await Promise.all([
      maybeMigrateFileCollectionToDatabase(COLLECTION_KEYS.subscriptions, SUBSCRIPTIONS_FILE),
      maybeMigrateFileCollectionToDatabase(COLLECTION_KEYS.pushSubscriptions, PUSH_SUBSCRIPTIONS_FILE),
      maybeMigrateFileCollectionToDatabase(COLLECTION_KEYS.reminderPlans, REMINDER_PLANS_FILE),
      maybeMigrateFileCollectionToDatabase(COLLECTION_KEYS.issueReports, ISSUE_REPORTS_FILE),
      maybeMigrateFileCollectionToDatabase(COLLECTION_KEYS.accounts, ACCOUNTS_FILE),
      maybeMigrateFileCollectionToDatabase(COLLECTION_KEYS.sessions, SESSIONS_FILE),
      maybeMigrateFileCollectionToDatabase(COLLECTION_KEYS.emailTokens, EMAIL_TOKENS_FILE),
      maybeMigrateFileCollectionToDatabase(COLLECTION_KEYS.signInAttempts, SIGN_IN_ATTEMPTS_FILE),
      maybeMigrateFileCollectionToDatabase(COLLECTION_KEYS.eventCounts, EVENT_COUNTS_FILE),
      maybeMigrateFileCollectionToDatabase(COLLECTION_KEYS.snowEmergencies, SNOW_EMERGENCIES_FILE),
      maybeMigrateFileCollectionToDatabase(COLLECTION_KEYS.snowNotices, SNOW_NOTICES_FILE)
    ]);
    storageBackend = "database";
    await backfillAccountTrials();
  } catch (error) {
    databaseEnabled = false;
    databasePool = null;
    databaseSchemaReady = false;
    storageBackend = "file";
    await ensureDataFiles();
    await backfillAccountTrials();
    console.error(`Database unavailable at startup, falling back to file storage: ${error.message}`);
  }
}

function fetchJson(url) {
  return new Promise((resolve, reject) => {
    https
      .get(url, (response) => {
        let body = "";

        response.on("data", (chunk) => {
          body += chunk;
        });

        response.on("end", () => {
          if (response.statusCode < 200 || response.statusCode >= 300) {
            reject(new Error(`Request failed with status ${response.statusCode}: ${body}`));
            return;
          }

          try {
            resolve(JSON.parse(body));
          } catch (error) {
            reject(error);
          }
        });
      })
      .on("error", reject);
  });
}

async function readRequestBody(request) {
  return new Promise((resolve, reject) => {
    let body = "";

    request.on("data", (chunk) => {
      body += chunk;
      if (body.length > 1_000_000) {
        reject(new Error("Request body too large."));
      }
    });

    request.on("end", () => resolve(body));
    request.on("error", reject);
  });
}

async function readSubscriptions() {
  if (isDatabaseConfigured()) {
    return readCollectionFromDatabase(COLLECTION_KEYS.subscriptions);
  }

  return readCollectionFromFile(SUBSCRIPTIONS_FILE);
}

async function writeSubscriptions(subscriptions) {
  if (isDatabaseConfigured()) {
    await writeCollectionToDatabase(COLLECTION_KEYS.subscriptions, subscriptions);
    return;
  }

  await writeCollectionToFile(SUBSCRIPTIONS_FILE, subscriptions);
}

async function readPushSubscriptions() {
  if (isDatabaseConfigured()) {
    return readCollectionFromDatabase(COLLECTION_KEYS.pushSubscriptions);
  }

  return readCollectionFromFile(PUSH_SUBSCRIPTIONS_FILE);
}

async function writePushSubscriptions(subscriptions) {
  if (isDatabaseConfigured()) {
    await writeCollectionToDatabase(COLLECTION_KEYS.pushSubscriptions, subscriptions);
    return;
  }

  await writeCollectionToFile(PUSH_SUBSCRIPTIONS_FILE, subscriptions);
}

async function readSnowEmergencies() {
  if (isDatabaseConfigured()) {
    return readCollectionFromDatabase(COLLECTION_KEYS.snowEmergencies);
  }

  return readCollectionFromFile(SNOW_EMERGENCIES_FILE);
}

async function writeSnowEmergencies(records) {
  if (isDatabaseConfigured()) {
    await writeCollectionToDatabase(COLLECTION_KEYS.snowEmergencies, records);
    return;
  }

  await writeCollectionToFile(SNOW_EMERGENCIES_FILE, records);
}

async function readSnowNotices() {
  if (isDatabaseConfigured()) {
    return readCollectionFromDatabase(COLLECTION_KEYS.snowNotices);
  }

  return readCollectionFromFile(SNOW_NOTICES_FILE);
}

async function writeSnowNotices(records) {
  if (isDatabaseConfigured()) {
    await writeCollectionToDatabase(COLLECTION_KEYS.snowNotices, records);
    return;
  }

  await writeCollectionToFile(SNOW_NOTICES_FILE, records);
}

async function readEventCounts() {
  if (isDatabaseConfigured()) {
    return readCollectionFromDatabase(COLLECTION_KEYS.eventCounts);
  }

  return readCollectionFromFile(EVENT_COUNTS_FILE);
}

async function writeEventCounts(rows) {
  if (isDatabaseConfigured()) {
    await writeCollectionToDatabase(COLLECTION_KEYS.eventCounts, rows);
    return;
  }

  await writeCollectionToFile(EVENT_COUNTS_FILE, rows);
}

async function readReminderPlans() {
  if (isDatabaseConfigured()) {
    return readCollectionFromDatabase(COLLECTION_KEYS.reminderPlans);
  }

  return readCollectionFromFile(REMINDER_PLANS_FILE);
}

async function writeReminderPlans(plans) {
  if (isDatabaseConfigured()) {
    await writeCollectionToDatabase(COLLECTION_KEYS.reminderPlans, plans);
    return;
  }

  await writeCollectionToFile(REMINDER_PLANS_FILE, plans);
}

async function readIssueReports() {
  if (isDatabaseConfigured()) {
    return readCollectionFromDatabase(COLLECTION_KEYS.issueReports);
  }

  return readCollectionFromFile(ISSUE_REPORTS_FILE);
}

async function writeIssueReports(reports) {
  if (isDatabaseConfigured()) {
    await writeCollectionToDatabase(COLLECTION_KEYS.issueReports, reports);
    return;
  }

  await writeCollectionToFile(ISSUE_REPORTS_FILE, reports);
}

async function readAccounts() {
  if (isDatabaseConfigured()) {
    return readCollectionFromDatabase(COLLECTION_KEYS.accounts);
  }

  return readCollectionFromFile(ACCOUNTS_FILE);
}

async function writeAccounts(records) {
  if (isDatabaseConfigured()) {
    await writeCollectionToDatabase(COLLECTION_KEYS.accounts, records);
    return;
  }

  await writeCollectionToFile(ACCOUNTS_FILE, records);
}

async function readSessions() {
  if (isDatabaseConfigured()) {
    return readCollectionFromDatabase(COLLECTION_KEYS.sessions);
  }

  return readCollectionFromFile(SESSIONS_FILE);
}

async function writeSessions(records) {
  if (isDatabaseConfigured()) {
    await writeCollectionToDatabase(COLLECTION_KEYS.sessions, records);
    return;
  }

  await writeCollectionToFile(SESSIONS_FILE, records);
}

async function readEmailTokens() {
  if (isDatabaseConfigured()) {
    return readCollectionFromDatabase(COLLECTION_KEYS.emailTokens);
  }

  return readCollectionFromFile(EMAIL_TOKENS_FILE);
}

async function writeEmailTokens(records) {
  if (isDatabaseConfigured()) {
    await writeCollectionToDatabase(COLLECTION_KEYS.emailTokens, records);
    return;
  }

  await writeCollectionToFile(EMAIL_TOKENS_FILE, records);
}

async function readSignInAttempts() {
  if (isDatabaseConfigured()) {
    return readCollectionFromDatabase(COLLECTION_KEYS.signInAttempts);
  }

  return readCollectionFromFile(SIGN_IN_ATTEMPTS_FILE);
}

async function writeSignInAttempts(records) {
  if (isDatabaseConfigured()) {
    await writeCollectionToDatabase(COLLECTION_KEYS.signInAttempts, records);
    return;
  }

  await writeCollectionToFile(SIGN_IN_ATTEMPTS_FILE, records);
}

// Issuing a new link retires the account's outstanding ones for the same purpose. Someone who
// clicks "resend" twice should not be left with two live reset links, and pruning here is what
// keeps the collection from growing without bound in the absence of a cleanup job.
async function issueEmailToken(accountId, purpose, ttlMs) {
  const { token, tokenHash } = accounts.createEmailToken();
  const existing = accounts.pruneExpiredEmailTokens(await readEmailTokens());
  const record = accounts.buildEmailTokenRecord({ accountId, purpose, tokenHash, ttlMs });

  await writeEmailTokens([
    record,
    ...existing.filter((item) => !(item.accountId === accountId && item.purpose === purpose))
  ]);

  return token;
}

// Consuming deletes. A spent token that is merely flagged still sits in the collection looking
// almost exactly like a live one, and telling them apart is the entire security property here.
async function consumeEmailToken(token, purpose) {
  const value = String(token || "");
  if (!value) {
    return null;
  }

  const tokenHash = accounts.hashEmailToken(value);
  const records = await readEmailTokens();
  const match = records.find((item) => item.tokenHash === tokenHash && item.purpose === purpose);

  if (!match) {
    return null;
  }

  await writeEmailTokens(records.filter((item) => item.id !== match.id));

  return accounts.isEmailTokenExpired(match) ? null : match;
}

async function revokeEmailTokens(accountId, purpose = "") {
  const records = await readEmailTokens();
  await writeEmailTokens(
    records.filter((item) => item.accountId !== accountId || (purpose && item.purpose !== purpose))
  );
}

// One place that knows where an unconfigured message goes, so no route has to.
function sendAccountEmail(message) {
  return mailer.sendEmail(message, { outboxPath: EMAIL_OUTBOX_FILE });
}

async function sendVerificationEmail(request, account) {
  const config = mailer.getEmailConfig();

  // Nothing to mint a token for when there is no way to deliver it.
  if (!config.enabled) {
    return { delivered: false, id: "", via: "disabled" };
  }

  const token = await issueEmailToken(account.id, "verify", config.verificationTokenTtlMs);

  return sendAccountEmail(
    mailer.buildVerificationEmail({
      to: account.email,
      link: mailer.buildActionLink(resolveReturnOrigin(request), "verify", token)
    })
  );
}

// Render terminates TLS in front of us, so the socket here is plain http even in production and
// request.socket.encrypted would drop the Secure attribute from every cookie we set. The proxy
// header is the only thing that knows. Locally there is no header and no TLS, which is what lets a
// session work over http://127.0.0.1:3000 during development.
function isSecureRequest(request) {
  const forwarded = String(request.headers["x-forwarded-proto"] || "").split(",")[0].trim();

  if (forwarded) {
    return forwarded === "https";
  }

  return Boolean(request.socket && request.socket.encrypted);
}

function getRequestIp(request) {
  const forwarded = String(request.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return forwarded || (request.socket && request.socket.remoteAddress) || "unknown";
}

async function resolveSession(request) {
  // The bearer token is read first because it is the explicit one: a client that sends a
  // header means it, and a stale cookie riding along on the same request must not win. A
  // browser never sends this header, so nothing about the cookie path changes.
  //
  // This shares the Authorization header with the admin token, and the two cannot be confused:
  // hasAdminAccess compares the whole header against a value from the environment and answers
  // false when it is unset, while a token that is not a live session simply hashes to nothing
  // here. Neither can be presented as the other.
  const jar = accounts.parseCookies(request.headers.cookie);
  const token = accounts.parseBearerToken(request.headers.authorization) || jar[accounts.SESSION_COOKIE_NAME];

  if (!token) {
    return { account: null, session: null };
  }

  const tokenHash = accounts.hashSessionToken(token);
  const sessions = await readSessions();
  const session = sessions.find((item) => item.tokenHash === tokenHash);

  if (!session || accounts.isSessionExpired(session)) {
    return { account: null, session: null };
  }

  const accountList = await readAccounts();
  const account = accountList.find((item) => item.id === session.accountId);

  return account ? { account, session } : { account: null, session: null };
}

async function startSession(request, response, account) {
  const { token, tokenHash } = accounts.createSessionToken();
  const sessions = accounts.pruneExpiredSessions(await readSessions());
  const record = accounts.buildSessionRecord({
    accountId: account.id,
    tokenHash,
    userAgent: request.headers["user-agent"] || ""
  });

  await writeSessions([record, ...sessions]);
  response.setHeader("Set-Cookie", accounts.buildSessionCookie(token, { secure: isSecureRequest(request) }));
  return { record, token };
}

// The raw token goes in the response body only when the client asks for it. A browser has no
// use for it -- it has the cookie, and the cookie is HttpOnly precisely so that page scripts
// cannot read it -- so handing the same 30-day credential to JS on every sign-in would put it
// somewhere an XSS could take it, and buy nothing. A shell that cannot use cookies asks.
function buildSessionTokenFields(body, started) {
  return body.issueSessionToken === true
    ? { sessionToken: started.token, sessionExpiresAt: started.record.expiresAt }
    : {};
}

// Sign-in throttling. The counters are held in memory and read from there, so the common case —
// deciding whether this attempt is allowed — costs nothing and never touches the database. They
// are also written through to a collection on every change, because the in-memory-only version
// handed an attacker a fresh budget of guesses on every deploy, and this app redeploys far more
// often than fifteen minutes. Only failures and clears write; a successful sign-in that was not
// preceded by a failure does no I/O at all.
//
// Both the email and the address are keyed so that neither guessing one account's password from
// many addresses nor spraying many accounts from one address gets an unlimited number of tries.
//
// The in-memory read is what makes this single-instance: a second Node process would keep its own
// view and the two would overwrite each other's counters rather than summing them. That is the
// right trade at one instance on Render, and it is the thing to revisit before scaling out — a
// shared counter means a round trip per attempt, which is what this deliberately avoids.
const SIGN_IN_ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
const SIGN_IN_MAX_ATTEMPTS_PER_EMAIL = 8;
const SIGN_IN_MAX_ATTEMPTS_PER_ADDRESS = 30;
const signInAttempts = new Map();

// Timestamps go to the collection as ISO strings, the way every other record in this app stores
// one, and come back as epoch milliseconds because that is what the window arithmetic below wants.
function serializeSignInAttempts(now) {
  const records = [];

  signInAttempts.forEach((entry, key) => {
    if (now - entry.firstAttemptAt > SIGN_IN_ATTEMPT_WINDOW_MS) {
      return;
    }

    records.push({
      key,
      count: entry.count,
      firstAttemptAt: new Date(entry.firstAttemptAt).toISOString()
    });
  });

  return records;
}

// Read back at boot. Anything expired or unparseable is dropped rather than trusted: a corrupt
// timestamp that lands in the future would throttle a real user out of their own account.
async function loadSignInAttempts(now = Date.now()) {
  let records;
  try {
    records = await readSignInAttempts();
  } catch (error) {
    console.error(`Could not read the sign-in attempt counters: ${error.message}`);
    return;
  }

  if (!Array.isArray(records)) {
    return;
  }

  records.forEach((record) => {
    const key = String(record?.key || "");
    const count = Number(record?.count);
    const firstAttemptAt = new Date(record?.firstAttemptAt || "").getTime();

    if (!key || !Number.isFinite(count) || count <= 0) {
      return;
    }

    if (!Number.isFinite(firstAttemptAt) || firstAttemptAt > now) {
      return;
    }

    if (now - firstAttemptAt > SIGN_IN_ATTEMPT_WINDOW_MS) {
      return;
    }

    signInAttempts.set(key, { count, firstAttemptAt });
  });
}

// The map is the source of truth and is mutated before this runs, so two concurrent failures both
// serialize the same latest state and converge — there is no lost update to guard against.
async function persistSignInAttempts(now) {
  try {
    await writeSignInAttempts(serializeSignInAttempts(now));
  } catch (error) {
    // A throttle that cannot write is still a throttle for the life of this process. Failing the
    // request instead would turn a full disk into an outage on the sign-in path.
    console.error(`Could not persist the sign-in attempt counters: ${error.message}`);
  }
}

function pruneSignInAttempts(now) {
  signInAttempts.forEach((entry, key) => {
    if (now - entry.firstAttemptAt > SIGN_IN_ATTEMPT_WINDOW_MS) {
      signInAttempts.delete(key);
    }
  });
}

function countSignInAttempts(key, now) {
  const entry = signInAttempts.get(key);

  if (!entry || now - entry.firstAttemptAt > SIGN_IN_ATTEMPT_WINDOW_MS) {
    return 0;
  }

  return entry.count;
}

// Takes every key at once so that a failure counted against both the address and the email costs
// one write rather than two.
async function recordSignInFailures(keys, now) {
  keys.forEach((key) => {
    const entry = signInAttempts.get(key);

    if (!entry || now - entry.firstAttemptAt > SIGN_IN_ATTEMPT_WINDOW_MS) {
      signInAttempts.set(key, { count: 1, firstAttemptAt: now });
      return;
    }

    entry.count += 1;
  });

  await persistSignInAttempts(now);
}

async function clearSignInFailures(keys, now = Date.now()) {
  const cleared = keys.filter((key) => signInAttempts.delete(key));

  // A sign-in that follows no failure has nothing to clear, and must not pay for a write.
  if (cleared.length === 0) {
    return;
  }

  await persistSignInAttempts(now);
}

function isSignInThrottled(emailKey, addressKey, now) {
  pruneSignInAttempts(now);

  return (
    countSignInAttempts(emailKey, now) >= SIGN_IN_MAX_ATTEMPTS_PER_EMAIL ||
    countSignInAttempts(addressKey, now) >= SIGN_IN_MAX_ATTEMPTS_PER_ADDRESS
  );
}

function getWebPushLibrary() {
  try {
    return require("web-push");
  } catch {
    return null;
  }
}

function getPushConfig() {
  const publicKey = process.env.VAPID_PUBLIC_KEY || "";
  const privateKey = process.env.VAPID_PRIVATE_KEY || "";
  const subject = process.env.VAPID_SUBJECT || "";
  const webPush = getWebPushLibrary();
  const libraryInstalled = Boolean(webPush);
  const hasKeys = Boolean(publicKey && privateKey && subject);
  const enabled = Boolean(libraryInstalled && hasKeys);

  if (enabled) {
    webPush.setVapidDetails(subject, publicKey, privateKey);
  }

  return {
    enabled,
    libraryInstalled,
    publicKey,
    subject,
    hasKeys,
    webPush
  };
}

function normalizeReminderJob(job) {
  return {
    id: String(job.id || ""),
    title: String(job.title || "Curb Alerts"),
    body: String(job.body || "Street sweeping reminder"),
    scheduledAt: String(job.scheduledAt || ""),
    setName: String(job.setName || ""),
    url: String(job.url || "/"),
    segmentLabels: Array.isArray(job.segmentLabels) ? job.segmentLabels.map((label) => String(label)) : [],
    triggerLabels: Array.isArray(job.triggerLabels) ? job.triggerLabels.map((label) => String(label)) : [],
    sentAt: job.sentAt ? String(job.sentAt) : null
  };
}

function isDeliverableJob(job) {
  return Boolean(job.id && job.scheduledAt && !Number.isNaN(new Date(job.scheduledAt).getTime()));
}

function mergeReminderJobs(existingJobs, nextJobs) {
  const existingJobsById = new Map((existingJobs || []).map((job) => [job.id, job]));
  return nextJobs.map((job) => {
    const previous = existingJobsById.get(job.id);
    return previous ? { ...job, sentAt: previous.sentAt || null } : { ...job, sentAt: null };
  });
}

function buildReminderPlanRecord(existingPlan, subscriptionRecord, endpoint, savedSets, jobs, accountId = null) {
  const now = new Date().toISOString();
  return {
    id: existingPlan?.id || `plan_${Date.now()}`,
    endpoint,
    accountId: accountId || subscriptionRecord.accountId || existingPlan?.accountId || null,
    subscriptionId: subscriptionRecord.id,
    deviceLabel: subscriptionRecord.deviceLabel || "",
    updatedAt: now,
    savedSets,
    jobs: mergeReminderJobs(existingPlan?.jobs || [], jobs)
  };
}

function cleanText(value, maxLength = 300) {
  return String(value || "").trim().slice(0, maxLength);
}

function normalizeIssueReport(body, request) {
  const selectedSegments = Array.isArray(body.selectedSegments)
    ? body.selectedSegments.slice(0, 25).map((segment) => ({
        id: cleanText(segment.id, 120),
        street: cleanText(segment.street, 160),
        sideKey: cleanText(segment.sideKey, 40),
        sideLabel: cleanText(segment.sideLabel, 80),
        nextSweep: cleanText(segment.nextSweep, 80),
        rule: cleanText(segment.rule, 240),
        source: cleanText(segment.source, 160)
      }))
    : [];

  return {
    id: `issue_${Date.now()}`,
    createdAt: new Date().toISOString(),
    createdAtClient: cleanText(body.createdAtClient, 80),
    type: cleanText(body.type || "Something else", 120),
    note: cleanText(body.note, 1500),
    selectedSegments,
    selectionCount: Number(body.selectionCount || selectedSegments.length) || selectedSegments.length,
    savedSetCount: Number(body.savedSetCount || 0) || 0,
    jobCount: Number(body.jobCount || 0) || 0,
    pushConnected: Boolean(body.pushConnected),
    hasUserLocation: Boolean(body.hasUserLocation),
    activeAreaLabel: cleanText(body.activeAreaLabel, 200),
    activeSourceLabel: cleanText(body.activeSourceLabel, 200),
    pageUrl: cleanText(body.pageUrl, 600),
    viewport: {
      width: Number(body.viewport?.width || 0) || 0,
      height: Number(body.viewport?.height || 0) || 0
    },
    userAgent: cleanText(body.userAgent || request.headers["user-agent"], 600)
  };
}

function buildDenverSweepUrl(address) {
  const url = new URL("Streets/Sweeping", DENVER_API_BASE);
  url.searchParams.set("address", address);
  return url.toString();
}

function buildDenverSweepUrlFromCoordinates(latitude, longitude) {
  const url = new URL("Streets/Sweeping", DENVER_API_BASE);
  url.searchParams.set("latitude", String(latitude));
  url.searchParams.set("longitude", String(longitude));
  return url.toString();
}

function parseStaticMapGeometry(staticMapUrl) {
  if (!staticMapUrl) {
    return { center: null, path: [] };
  }

  try {
    const url = new URL(staticMapUrl);
    const center = url.searchParams.get("center");
    const pathValue = url.searchParams.get("path");

    return {
      center: center
        ? center.split(",").map((value) => Number(value.trim()))
        : null,
      path: pathValue
        ? pathValue.split("|").map((pair) => {
            const [lat, lng] = pair.split(",");
            return [Number(lat), Number(lng)];
          })
        : []
    };
  } catch {
    return { center: null, path: [] };
  }
}

function normalizeRoute(route) {
  const geometry = parseStaticMapGeometry(route.StaticMapUrl);
  return {
    id: route.Id,
    streetId: route.StreetId,
    streetName: route.StreetName,
    from: route.From,
    to: route.To,
    sweepType: route.SweepType,
    leftSweepDirection: route.LeftSweepDirection,
    rightSweepDirection: route.RightSweepDirection,
    leftSweepingRule: route.LeftSweepingRule,
    rightSweepingRule: route.RightSweepingRule,
    schedules: route.Schedules || [],
    isPosted: Boolean(route.IsPosted),
    subscriptions: {
      emailLeft: Boolean(route.IsSubEmailLeft),
      emailRight: Boolean(route.IsSubEmailRight),
      textLeft: Boolean(route.IsSubTextLeft),
      textRight: Boolean(route.IsSubTextRight),
      pushLeft: Boolean(route.IsSubPushLeft),
      pushRight: Boolean(route.IsSubPushRight)
    },
    map: {
      staticMapUrl: route.StaticMapUrl,
      center: geometry.center,
      path: geometry.path
    }
  };
}

function summarizeRoutes(queryLabel, routes) {
  const normalizedRoutes = routes.map(normalizeRoute);
  const scheduledCount = normalizedRoutes.filter((route) => route.sweepType === "Scheduled").length;

  return {
    address: queryLabel,
    routeCount: normalizedRoutes.length,
    scheduledCount,
    routes: normalizedRoutes
  };
}

// Every call here becomes a request to Denver's city service, which is the one place a caller's
// traffic costs a third party something. The app mostly reads the static payload and makes a few
// lookups a minute, so this ceiling is far above real use; it only stops a scraper or a runaway
// loop from handing Denver the load. Counted before the parameters are checked, so a flood of
// malformed requests is limited too. In memory and per instance, like the other throttles here.
const DENVER_LOOKUPS_PER_MINUTE = 60;
const denverLookupRateWindow = new Map();

function isDenverLookupRateLimited(request) {
  const minute = Math.floor(Date.now() / 60000);
  const address = getRequestIp(request);
  const entry = denverLookupRateWindow.get(address);
  if (!entry || entry.minute !== minute) {
    if (denverLookupRateWindow.size > 10000) {
      denverLookupRateWindow.clear();
    }
    denverLookupRateWindow.set(address, { minute, count: 1 });
    return false;
  }

  entry.count += 1;
  return entry.count > DENVER_LOOKUPS_PER_MINUTE;
}

async function handleDenverLookup(request, response, url) {
  if (isDenverLookupRateLimited(request)) {
    response.writeHead(429, {
      "Content-Type": "application/json; charset=utf-8",
      "Retry-After": String(60 - (Math.floor(Date.now() / 1000) % 60))
    });
    response.end(JSON.stringify({ error: "Too many lookups. Try again in a minute." }));
    return;
  }

  const address = url.searchParams.get("address");
  const latitude = Number(url.searchParams.get("latitude"));
  const longitude = Number(url.searchParams.get("longitude"));
  const hasCoordinates = Number.isFinite(latitude) && Number.isFinite(longitude);

  if (!address && !hasCoordinates) {
    sendJson(response, 400, { error: "Address or latitude/longitude is required." });
    return;
  }

  try {
    const denverResponse = await fetchJson(
      hasCoordinates ? buildDenverSweepUrlFromCoordinates(latitude, longitude) : buildDenverSweepUrl(address)
    );
    const queryLabel = hasCoordinates ? `${latitude.toFixed(6)}, ${longitude.toFixed(6)}` : address;
    const summary = summarizeRoutes(queryLabel, denverResponse.Routes || []);
    sendJson(response, 200, summary);
  } catch (error) {
    sendJson(response, 502, {
      error: "Unable to reach the Denver street sweeping service right now.",
      details: error.message
    });
  }
}

async function handleSubscriptions(request, response, url) {
  if (request.method === "GET") {
    if (!hasAdminAccess(request)) {
      sendJson(response, 403, { error: "Not authorized." });
      return;
    }

    const subscriptions = await readSubscriptions();
    sendJson(response, 200, subscriptions);
    return;
  }

  if (request.method === "POST") {
    try {
      const body = JSON.parse(await readRequestBody(request));
      const subscriptions = await readSubscriptions();
      const record = {
        id: `sub_${Date.now()}`,
        createdAt: new Date().toISOString(),
        address: body.address || "",
        routeId: body.routeId || null,
        streetName: body.streetName || "",
        side: body.side || "",
        sweepType: body.sweepType || "",
        selectedDate: body.selectedDate || "",
        reminders: Array.isArray(body.reminders) ? body.reminders : [],
        pushPreference: body.pushPreference || "planned",
        note: body.note || ""
      };

      subscriptions.unshift(record);
      await writeSubscriptions(subscriptions);
      sendJson(response, 201, record);
    } catch (error) {
      sendJson(response, 400, { error: "Invalid subscription payload.", details: error.message });
    }
    return;
  }

  if (request.method === "DELETE") {
    const id = url.pathname.split("/").pop();
    const subscriptions = await readSubscriptions();
    const nextSubscriptions = subscriptions.filter((item) => item.id !== id);

    if (nextSubscriptions.length === subscriptions.length) {
      sendJson(response, 404, { error: "Subscription not found." });
      return;
    }

    await writeSubscriptions(nextSubscriptions);
    sendJson(response, 200, { ok: true });
    return;
  }

  sendJson(response, 405, { error: "Method not allowed." });
}

async function handlePushConfig(response) {
  const config = getPushConfig();
  sendJson(response, 200, {
    enabled: config.enabled,
    libraryInstalled: config.libraryInstalled,
    hasKeys: config.hasKeys,
    publicKey: config.publicKey || null
  });
}

async function handlePushSubscriptions(request, response, url) {
  if (request.method === "GET") {
    if (!hasAdminAccess(request)) {
      sendJson(response, 403, { error: "Not authorized." });
      return;
    }

    const subscriptions = await readPushSubscriptions();
    sendJson(response, 200, {
      count: subscriptions.length,
      subscriptions
    });
    return;
  }

  if (request.method === "POST") {
    if (refuseWebReminders(response)) {
      return;
    }

    try {
      const body = JSON.parse(await readRequestBody(request));
      const subscription = body.subscription;

      if (!subscription || !subscription.endpoint || !subscription.keys?.p256dh || !subscription.keys?.auth) {
        sendJson(response, 400, { error: "A valid Push API subscription is required." });
        return;
      }

      const { account } = await resolveSession(request);
      const subscriptions = await readPushSubscriptions();
      const existing = subscriptions.find((item) => item.endpoint === subscription.endpoint);
      const now = new Date().toISOString();
      const record = {
        id: existing?.id || `push_${Date.now()}`,
        endpoint: subscription.endpoint,
        accountId: account?.id || existing?.accountId || null,
        keys: subscription.keys,
        userAgent: body.userAgent || request.headers["user-agent"] || "",
        deviceLabel: body.deviceLabel || "",
        createdAt: existing?.createdAt || now,
        updatedAt: now
      };

      const nextSubscriptions = existing
        ? subscriptions.map((item) => (item.endpoint === subscription.endpoint ? record : item))
        : [record, ...subscriptions];

      await writePushSubscriptions(nextSubscriptions);
      sendJson(response, 201, {
        ok: true,
        subscriptionId: record.id
      });
    } catch (error) {
      sendJson(response, 400, {
        error: "Invalid push subscription payload.",
        details: error.message
      });
    }
    return;
  }

  if (request.method === "DELETE") {
    const endpoint = url.searchParams.get("endpoint");
    if (!endpoint) {
      sendJson(response, 400, { error: "An endpoint query parameter is required." });
      return;
    }

    const subscriptions = await readPushSubscriptions();
    const nextSubscriptions = subscriptions.filter((item) => item.endpoint !== endpoint);
    await writePushSubscriptions(nextSubscriptions);
    sendJson(response, 200, { ok: true });
    return;
  }

  sendJson(response, 405, { error: "Method not allowed." });
}

async function handleReminderPlans(request, response, url) {
  if (request.method === "GET") {
    const endpoint = url.searchParams.get("endpoint");
    const plans = await readReminderPlans();

    if (!endpoint) {
      if (!hasAdminAccess(request)) {
        sendJson(response, 403, { error: "Not authorized." });
        return;
      }

      sendJson(response, 200, {
        count: plans.length,
        plans
      });
      return;
    }

    const plan = plans.find((item) => item.endpoint === endpoint);
    sendJson(response, 200, {
      plan: plan || null
    });
    return;
  }

  if (request.method === "POST") {
    if (refuseWebReminders(response)) {
      return;
    }

    try {
      const body = JSON.parse(await readRequestBody(request));
      const endpoint = String(body.endpoint || "");
      const jobs = Array.isArray(body.jobs) ? body.jobs.map(normalizeReminderJob).filter(isDeliverableJob) : [];
      const savedSets = Array.isArray(body.savedSets)
        ? body.savedSets.map((set) => ({
            id: String(set.id || ""),
            name: String(set.name || ""),
            segmentIds: Array.isArray(set.segmentIds) ? set.segmentIds.map((segmentId) => String(segmentId)) : [],
            createdAt: String(set.createdAt || "")
          }))
        : [];

      if (!endpoint) {
        sendJson(response, 400, { error: "A push subscription endpoint is required." });
        return;
      }

      const subscriptions = await readPushSubscriptions();
      const subscriptionRecord = subscriptions.find((item) => item.endpoint === endpoint);
      if (!subscriptionRecord) {
        sendJson(response, 404, { error: "Push subscription not found for that device." });
        return;
      }

      const { account } = await resolveSession(request);
      const plans = await readReminderPlans();
      const existing = plans.find((item) => item.endpoint === endpoint);
      const nextPlan = buildReminderPlanRecord(existing, subscriptionRecord, endpoint, savedSets, jobs, account?.id || null);
      const nextPlans = existing
        ? plans.map((item) => (item.endpoint === endpoint ? nextPlan : item))
        : [nextPlan, ...plans];

      await writeReminderPlans(nextPlans);
      sendJson(response, 200, {
        ok: true,
        planId: nextPlan.id,
        queuedJobCount: nextPlan.jobs.filter((job) => !job.sentAt).length
      });
    } catch (error) {
      sendJson(response, 400, {
        error: "Invalid reminder plan payload.",
        details: error.message
      });
    }
    return;
  }

  if (request.method === "DELETE") {
    const endpoint = url.searchParams.get("endpoint");
    if (!endpoint) {
      sendJson(response, 400, { error: "An endpoint query parameter is required." });
      return;
    }

    const plans = await readReminderPlans();
    const nextPlans = plans.filter((item) => item.endpoint !== endpoint);
    await writeReminderPlans(nextPlans);
    sendJson(response, 200, { ok: true });
    return;
  }

  sendJson(response, 405, { error: "Method not allowed." });
}

async function handleIssueReports(request, response, url) {
  if (request.method === "GET") {
    if (!hasIssueReportAdminAccess(request)) {
      sendJson(response, 403, { error: "Issue report access is private." });
      return;
    }

    const reports = await readIssueReports();
    sendJson(response, 200, {
      count: reports.length,
      reports
    });
    return;
  }

  if (request.method === "POST") {
    try {
      const body = JSON.parse(await readRequestBody(request));
      const record = normalizeIssueReport(body, request);

      if (!record.note) {
        sendJson(response, 400, { error: "A quick note is required." });
        return;
      }

      const reports = await readIssueReports();
      const nextReports = [record, ...reports].slice(0, 500);
      await writeIssueReports(nextReports);
      sendJson(response, 201, {
        ok: true,
        reportId: record.id
      });
    } catch (error) {
      sendJson(response, 400, {
        error: "Invalid issue report payload.",
        details: error.message
      });
    }
    return;
  }

  if (request.method === "DELETE") {
    if (!hasIssueReportAdminAccess(request)) {
      sendJson(response, 403, { error: "Issue report access is private." });
      return;
    }

    const id = url.pathname.split("/").pop();
    const reports = await readIssueReports();
    const nextReports = reports.filter((item) => item.id !== id);

    if (nextReports.length === reports.length) {
      sendJson(response, 404, { error: "Issue report not found." });
      return;
    }

    await writeIssueReports(nextReports);
    sendJson(response, 200, { ok: true });
    return;
  }

  sendJson(response, 405, { error: "Method not allowed." });
}

async function updateAccount(accountId, mutate) {
  const records = await readAccounts();
  const existing = records.find((item) => item.id === accountId);

  if (!existing) {
    return null;
  }

  const next = {
    ...mutate(existing),
    updatedAt: new Date().toISOString()
  };

  await writeAccounts(records.map((item) => (item.id === accountId ? next : item)));
  return next;
}

// Signing in against an address with no account still costs a full scrypt verification, so the
// response time does not tell an attacker which addresses are registered. The decoy hash is derived
// from a random string generated at boot and never matches anything.
let timingDecoyHashPromise = null;

function getTimingDecoyHash() {
  if (!timingDecoyHashPromise) {
    timingDecoyHashPromise = accounts.hashPassword(accounts.createSessionToken().token);
  }

  return timingDecoyHashPromise;
}

async function handleAccounts(request, response) {
  if (request.method !== "POST") {
    sendJson(response, 405, { error: "Method not allowed." });
    return;
  }

  let body;
  try {
    body = JSON.parse(await readRequestBody(request));
  } catch (error) {
    sendJson(response, 400, { error: "Invalid sign-up payload.", details: error.message });
    return;
  }

  const email = accounts.normalizeEmail(body.email);
  const password = String(body.password || "");

  if (!accounts.isValidEmail(email)) {
    sendJson(response, 400, { error: "Enter a valid email address." });
    return;
  }

  const passwordCheck = accounts.validatePassword(password, email);
  if (!passwordCheck.ok) {
    sendJson(response, 400, { error: passwordCheck.error });
    return;
  }

  // Creating accounts is throttled by address for the same reason signing in is: without it, one
  // script can fill the accounts collection.
  const addressKey = `signup:${getRequestIp(request)}`;
  const now = Date.now();
  if (isSignInThrottled("signup:none", addressKey, now)) {
    sendJson(response, 429, { error: "Too many attempts. Try again in a few minutes." });
    return;
  }

  const existingAccounts = await readAccounts();
  if (existingAccounts.some((item) => item.email === email)) {
    // This does confirm the address is registered, which sign-in deliberately refuses to do. There
    // is no way around it on a sign-up form without email verification gating account creation, and
    // that trade is worth revisiting when verification lands.
    await recordSignInFailures([addressKey], now);
    sendJson(response, 409, { error: "An account with that email already exists. Try signing in." });
    return;
  }

  const passwordHash = await accounts.hashPassword(password);
  const record = accounts.buildAccountRecord({ email, passwordHash });
  // buildAccountRecord opens a trial of its own; restating it here keeps the length in one place
  // for a caller that wants to vary it, and costs nothing when it does not.
  record.billing = accounts.buildTrialBilling(new Date(record.createdAt), accounts.TRIAL_DAYS);
  record.library = { savedSets: [], updatedAt: record.createdAt };

  await writeAccounts([record, ...existingAccounts]);
  const started = await startSession(request, response, record);
  await attachSessionToDevices(record.id, body.pushEndpoint);

  sendJson(response, 201, {
    account: accounts.toPublicAccount(record),
    ...buildSessionTokenFields(body, started)
  });

  // After the response, and deliberately not awaited. Verification gates nothing in this app, so
  // an email provider having a bad minute must not be the reason someone cannot create an account.
  sendVerificationEmail(request, record).catch((error) => {
    console.error(`Could not send a verification email at sign-up: ${error.message}`);
  });
}

async function handleSessions(request, response) {
  if (request.method === "POST") {
    let body;
    try {
      body = JSON.parse(await readRequestBody(request));
    } catch (error) {
      sendJson(response, 400, { error: "Invalid sign-in payload.", details: error.message });
      return;
    }

    const email = accounts.normalizeEmail(body.email);
    const password = String(body.password || "");
    const now = Date.now();
    const emailKey = `signin:${email}`;
    const addressKey = `signin:${getRequestIp(request)}`;

    if (isSignInThrottled(emailKey, addressKey, now)) {
      sendJson(response, 429, { error: "Too many sign-in attempts. Try again in a few minutes." });
      return;
    }

    const accountList = await readAccounts();
    const account = accountList.find((item) => item.email === email);
    const passwordMatches = account
      ? await accounts.verifyPassword(password, account.passwordHash)
      : await accounts.verifyPassword(password, await getTimingDecoyHash());

    if (!account || !passwordMatches) {
      await recordSignInFailures([emailKey, addressKey], now);
      // One message for both failures. Telling the user which half was wrong tells an attacker
      // which addresses have accounts.
      sendJson(response, 401, { error: "That email and password don't match an account." });
      return;
    }

    await clearSignInFailures([emailKey, addressKey], now);
    const started = await startSession(request, response, account);
    await attachSessionToDevices(account.id, body.pushEndpoint);

    sendJson(response, 200, {
      account: accounts.toPublicAccount(account),
      ...buildSessionTokenFields(body, started)
    });
    return;
  }

  if (request.method === "DELETE") {
    // Signing out has to revoke whichever credential was presented, or a shell would keep a
    // working token after the app told it it had signed out.
    const jar = accounts.parseCookies(request.headers.cookie);
    const token = accounts.parseBearerToken(request.headers.authorization) || jar[accounts.SESSION_COOKIE_NAME];

    if (token) {
      const tokenHash = accounts.hashSessionToken(token);
      const sessions = accounts.pruneExpiredSessions(await readSessions());
      await writeSessions(sessions.filter((item) => item.tokenHash !== tokenHash));
    }

    response.setHeader("Set-Cookie", accounts.buildExpiredSessionCookie({ secure: isSecureRequest(request) }));
    sendJson(response, 200, { ok: true });
    return;
  }

  sendJson(response, 405, { error: "Method not allowed." });
}

// A device is still identified to the push service by its endpoint; signing in is what ties that
// endpoint to a person. Without this, a paid account on a new phone would have no way to say which
// push subscription belongs to it, and the reminder dispatcher would have nothing to bill against.
async function attachSessionToDevices(accountId, pushEndpoint) {
  const endpoint = String(pushEndpoint || "");
  if (!endpoint) {
    return;
  }

  const subscriptions = await readPushSubscriptions();
  if (subscriptions.some((item) => item.endpoint === endpoint && item.accountId !== accountId)) {
    await writePushSubscriptions(
      subscriptions.map((item) => (item.endpoint === endpoint ? { ...item, accountId } : item))
    );
  }

  const plans = await readReminderPlans();
  if (plans.some((item) => item.endpoint === endpoint && item.accountId !== accountId)) {
    await writeReminderPlans(plans.map((item) => (item.endpoint === endpoint ? { ...item, accountId } : item)));
  }
}

async function handleCurrentAccount(request, response) {
  const { account } = await resolveSession(request);

  if (request.method === "GET") {
    // A signed-out visitor is not an error here. The whole app works without an account, so the
    // client asks this on every load and renders whichever answer it gets.
    sendJson(response, 200, { account: accounts.toPublicAccount(account) });
    return;
  }

  if (!account) {
    sendJson(response, 401, { error: "Sign in first." });
    return;
  }

  if (request.method === "DELETE") {
    let body;
    try {
      body = JSON.parse(await readRequestBody(request));
    } catch {
      body = {};
    }

    const confirmed = await accounts.verifyPassword(String(body.password || ""), account.passwordHash);
    if (!confirmed) {
      sendJson(response, 403, { error: "Enter your current password to delete the account." });
      return;
    }

    // Deleting the account takes the reminders with it. Leaving orphaned push subscriptions behind
    // would keep sending notifications to a phone whose owner just asked to be forgotten.
    const [accountList, sessions, plans, pushSubscriptions, emailTokens] = await Promise.all([
      readAccounts(),
      readSessions(),
      readReminderPlans(),
      readPushSubscriptions(),
      readEmailTokens()
    ]);

    await Promise.all([
      writeAccounts(accountList.filter((item) => item.id !== account.id)),
      writeSessions(sessions.filter((item) => item.accountId !== account.id)),
      writeReminderPlans(plans.filter((item) => item.accountId !== account.id)),
      writePushSubscriptions(pushSubscriptions.filter((item) => item.accountId !== account.id)),
      // A live reset link outliving the account it belongs to would be a way to resurrect it if the
      // address is ever reused.
      writeEmailTokens(emailTokens.filter((item) => item.accountId !== account.id))
    ]);

    response.setHeader("Set-Cookie", accounts.buildExpiredSessionCookie({ secure: isSecureRequest(request) }));
    sendJson(response, 200, { ok: true });
    return;
  }

  sendJson(response, 405, { error: "Method not allowed." });
}

async function handleAccountPassword(request, response) {
  if (request.method !== "POST") {
    sendJson(response, 405, { error: "Method not allowed." });
    return;
  }

  const { account, session } = await resolveSession(request);
  if (!account) {
    sendJson(response, 401, { error: "Sign in first." });
    return;
  }

  let body;
  try {
    body = JSON.parse(await readRequestBody(request));
  } catch (error) {
    sendJson(response, 400, { error: "Invalid password payload.", details: error.message });
    return;
  }

  const currentMatches = await accounts.verifyPassword(String(body.currentPassword || ""), account.passwordHash);
  if (!currentMatches) {
    sendJson(response, 403, { error: "Your current password is not correct." });
    return;
  }

  const check = accounts.validatePassword(String(body.newPassword || ""), account.email);
  if (!check.ok) {
    sendJson(response, 400, { error: check.error });
    return;
  }

  const passwordHash = await accounts.hashPassword(String(body.newPassword));
  await updateAccount(account.id, (existing) => ({ ...existing, passwordHash }));

  // Changing a password is how someone reacts to thinking it was stolen, so every other session has
  // to go. The one making this request survives, or the user is signed out of the page they are on.
  const sessions = accounts.pruneExpiredSessions(await readSessions());
  await writeSessions(sessions.filter((item) => item.accountId !== account.id || item.id === session.id));

  // Any reset link already sitting in the mailbox is now a way back in to an account whose owner
  // has just deliberately changed the password. Retire them for the same reason the sessions go.
  await revokeEmailTokens(account.id, "reset");

  sendJson(response, 200, { ok: true });
}

// Whether the app can send mail at all. The client asks so it can hide "Forgot password?" rather
// than offer a link the server has no provider to deliver — a reset that silently goes nowhere is
// worse than an honest absence, because the user waits for it instead of asking for help.
async function handleEmailConfig(request, response) {
  if (request.method !== "GET") {
    sendJson(response, 405, { error: "Method not allowed." });
    return;
  }

  sendJson(response, 200, mailer.getPublicEmailConfig());
}

// Sending, or re-sending, the confirmation link for the signed-in account. This one is awaited
// rather than fired off, because the user is looking at a button and deserves to be told whether
// it worked; the enumeration argument that makes the reset route fire-and-forget does not apply
// when the caller already holds a session for the address in question.
async function handleAccountVerification(request, response) {
  if (request.method !== "POST") {
    sendJson(response, 405, { error: "Method not allowed." });
    return;
  }

  const { account } = await resolveSession(request);
  if (!account) {
    sendJson(response, 401, { error: "Sign in first." });
    return;
  }

  if (account.emailVerifiedAt) {
    sendJson(response, 200, { ok: true, alreadyVerified: true });
    return;
  }

  const config = mailer.getEmailConfig();
  if (!config.enabled) {
    sendJson(response, 503, { error: "Email isn't configured on this server yet." });
    return;
  }

  const addressKey = `verify:${getRequestIp(request)}`;
  const now = Date.now();
  if (isSignInThrottled(`verify:${account.email}`, addressKey, now)) {
    sendJson(response, 429, { error: "Too many requests. Try again in a few minutes." });
    return;
  }
  await recordSignInFailures([`verify:${account.email}`, addressKey], now);

  try {
    await sendVerificationEmail(request, account);
  } catch (error) {
    console.error(`Could not send a verification email: ${error.message}`);
    sendJson(response, 502, { error: "We couldn't send that email. Try again in a moment." });
    return;
  }

  sendJson(response, 200, { ok: true });
}

// Consuming a confirmation link. No session required: the link is very often opened on a phone
// while the account was created on a laptop, and refusing it there would make the mail useless on
// the device most likely to receive it.
async function handleEmailVerify(request, response) {
  if (request.method !== "POST") {
    sendJson(response, 405, { error: "Method not allowed." });
    return;
  }

  let body;
  try {
    body = JSON.parse(await readRequestBody(request));
  } catch (error) {
    sendJson(response, 400, { error: "Invalid verification payload.", details: error.message });
    return;
  }

  const record = await consumeEmailToken(body.token, "verify");
  if (!record) {
    sendJson(response, 400, { error: "That confirmation link has expired or already been used." });
    return;
  }

  const updated = await updateAccount(record.accountId, (existing) => ({
    ...existing,
    emailVerifiedAt: existing.emailVerifiedAt || new Date().toISOString()
  }));

  if (!updated) {
    sendJson(response, 400, { error: "That account no longer exists." });
    return;
  }

  sendJson(response, 200, { ok: true, email: updated.email });
}

// Requesting a reset link.
//
// This answers 200 whether or not the address has an account, and it answers before the mail is
// sent. Both halves matter: the identical body is what stops the endpoint being a membership
// oracle for any address someone cares to try, and replying first is what stops the *timing* being
// one — a found account does hundreds of milliseconds of provider work that a missing one does
// not, and that gap is as readable as a different status code would be.
async function handlePasswordResets(request, response) {
  if (request.method !== "POST") {
    sendJson(response, 405, { error: "Method not allowed." });
    return;
  }

  let body;
  try {
    body = JSON.parse(await readRequestBody(request));
  } catch (error) {
    sendJson(response, 400, { error: "Invalid reset payload.", details: error.message });
    return;
  }

  const address = accounts.normalizeEmail(body.email);
  const config = mailer.getEmailConfig();

  if (!config.enabled) {
    sendJson(response, 503, { error: "Email isn't configured on this server yet." });
    return;
  }

  const now = Date.now();
  const emailKey = `reset:${address}`;
  const addressKey = `reset:${getRequestIp(request)}`;

  if (isSignInThrottled(emailKey, addressKey, now)) {
    sendJson(response, 429, { error: "Too many reset requests. Try again in a few minutes." });
    return;
  }

  // Recorded on every request rather than on failures, because from here there is no such thing as
  // a failed one — the answer is the same either way, so the counter is all that bounds it.
  await recordSignInFailures([emailKey, addressKey], now);

  const sent = "If that address has an account, a reset link is on its way.";
  sendJson(response, 200, { ok: true, message: sent });

  if (!accounts.isValidEmail(address)) {
    return;
  }

  const accountList = await readAccounts();
  const account = accountList.find((item) => item.email === address);
  if (!account) {
    return;
  }

  try {
    const token = await issueEmailToken(account.id, "reset", config.resetTokenTtlMs);
    await sendAccountEmail(
      mailer.buildPasswordResetEmail({
        to: account.email,
        link: mailer.buildActionLink(resolveReturnOrigin(request), "reset", token)
      })
    );
  } catch (error) {
    // The response has already gone. Logging is all that is left, and it is the only place an
    // operator will see that a provider is refusing mail.
    console.error(`Could not send a password reset email: ${error.message}`);
  }
}

// Completing a reset. The token is the credential here, so it is spent on the first attempt
// whether or not the new password passes validation — otherwise a link in a mailbox someone else
// can read stays live through any number of tries.
async function handlePasswordResetConfirm(request, response) {
  if (request.method !== "POST") {
    sendJson(response, 405, { error: "Method not allowed." });
    return;
  }

  let body;
  try {
    body = JSON.parse(await readRequestBody(request));
  } catch (error) {
    sendJson(response, 400, { error: "Invalid reset payload.", details: error.message });
    return;
  }

  const record = await consumeEmailToken(body.token, "reset");
  if (!record) {
    sendJson(response, 400, { error: "That reset link has expired or already been used." });
    return;
  }

  const accountList = await readAccounts();
  const account = accountList.find((item) => item.id === record.accountId);
  if (!account) {
    sendJson(response, 400, { error: "That account no longer exists." });
    return;
  }

  const check = accounts.validatePassword(String(body.password || ""), account.email);
  if (!check.ok) {
    sendJson(response, 400, { error: check.error });
    return;
  }

  const passwordHash = await accounts.hashPassword(String(body.password));

  // Reaching a reset link proves control of the mailbox, which is the same evidence the
  // confirmation link asks for — so completing one verifies the address as a side effect rather
  // than leaving the user a second link to click for something they have just demonstrated.
  await updateAccount(account.id, (existing) => ({
    ...existing,
    passwordHash,
    emailVerifiedAt: existing.emailVerifiedAt || new Date().toISOString()
  }));

  // Every session goes, with no survivor. A reset is what someone does when they believe the
  // account is compromised, and unlike a password change there is no session on this request that
  // we have any reason to trust.
  const sessions = accounts.pruneExpiredSessions(await readSessions());
  await writeSessions(sessions.filter((item) => item.accountId !== account.id));
  await revokeEmailTokens(account.id, "reset");

  sendJson(response, 200, { ok: true });
}

// The upgrade path off device-local storage. Saved curb sets live in localStorage for anonymous
// users and always will; this is where they go once there is an account to hang them on, so a new
// phone or a cleared browser does not lose them.
async function handleAccountLibrary(request, response) {
  const { account } = await resolveSession(request);

  if (!account) {
    sendJson(response, 401, { error: "Sign in first." });
    return;
  }

  // Nothing in this app is gated on entitlement, and while that is true this endpoint must not be
  // either. It used to answer 402 to a lapsed trial, which was correct when there was a checkout
  // to send that customer to; with the payment path removed on 2026-09-03 the same 402 would have
  // locked every account out of its own sync fourteen days after signing up, with no way at all to
  // unlock it. An unsellable paywall is just a bug.
  //
  // The entitlement itself is still computed and still crosses the wire on /api/accounts/me, and
  // the trial clock still runs. This is the one line to change when a purchase path exists — put
  // the 402 back here, and nowhere else.
  //
  // Wherever that gate lands, it stays off reminders. They key on the push endpoint rather than the
  // account and fire for signed-out users, which is the point: withholding a sweeping alert to
  // collect a subscription is how someone gets a ticket.

  if (request.method === "GET") {
    sendJson(response, 200, { library: account.library || { savedSets: [], updatedAt: null } });
    return;
  }

  if (request.method === "POST") {
    let body;
    try {
      body = JSON.parse(await readRequestBody(request));
    } catch (error) {
      sendJson(response, 400, { error: "Invalid library payload.", details: error.message });
      return;
    }

    const savedSets = Array.isArray(body.savedSets)
      ? body.savedSets.slice(0, 200).map((set) => ({
          id: String(set.id || ""),
          name: cleanText(set.name, 120),
          sourceLabel: cleanText(set.sourceLabel, 200),
          lookupAddress: cleanText(set.lookupAddress, 200),
          segmentIds: Array.isArray(set.segmentIds)
            ? set.segmentIds.slice(0, 200).map((segmentId) => String(segmentId))
            : [],
          createdAt: String(set.createdAt || "")
        }))
      : [];

    const library = { savedSets, updatedAt: new Date().toISOString() };
    await updateAccount(account.id, (existing) => ({ ...existing, library }));

    sendJson(response, 200, { ok: true, library });
    return;
  }

  sendJson(response, 405, { error: "Method not allowed." });
}

// Where a verification or reset link points. An explicit APP_ORIGIN wins; otherwise the request's
// own origin is used, but only if it is one we already trust with a session cookie. Host is a
// client-supplied header, and the allowlist is what stops it choosing the origin: a link built from
// an attacker-supplied Host would arrive in the victim's inbox pointing at the attacker's server.
function resolveReturnOrigin(request) {
  const configured = String(process.env.APP_ORIGIN || "").replace(/\/+$/, "");
  if (configured) {
    return configured;
  }

  const host = String(request.headers.host || "");
  const candidate = normalizeOrigin(`${isSecureRequest(request) ? "https" : "http"}://${host}`);

  return candidate && CREDENTIALED_ORIGINS.has(candidate) ? candidate : [...CREDENTIALED_ORIGINS][0];
}

async function handleScheduledPushTest(request, response) {
  if (request.method !== "POST") {
    sendJson(response, 405, { error: "Method not allowed." });
    return;
  }

  if (refuseWebReminders(response)) {
    return;
  }

  const config = getPushConfig();
  if (!config.enabled) {
    sendJson(response, 503, {
      error: "Web push is not configured yet.",
      details: "Set VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, and VAPID_SUBJECT, then install the web-push package."
    });
    return;
  }

  try {
    const body = JSON.parse(await readRequestBody(request));
    const endpoint = String(body.endpoint || "");
    const requestedDelay = Number(body.delayMinutes || 2);
    const delayMinutes = Number.isFinite(requestedDelay) ? Math.min(Math.max(Math.round(requestedDelay), 1), 15) : 2;

    if (!endpoint) {
      sendJson(response, 400, { error: "A push subscription endpoint is required." });
      return;
    }

    const subscriptions = await readPushSubscriptions();
    const subscriptionRecord = subscriptions.find((item) => item.endpoint === endpoint);
    if (!subscriptionRecord) {
      sendJson(response, 404, { error: "Push subscription not found for that device." });
      return;
    }

    const plans = await readReminderPlans();
    const existing = plans.find((item) => item.endpoint === endpoint);
    const scheduledAt = new Date(Date.now() + delayMinutes * 60 * 1000);
    const testJob = normalizeReminderJob({
      id: `job-scheduled-test-${Date.now()}`,
      title: "Curb Alerts scheduled test",
      body: `This is a live ${delayMinutes}-minute test of your automatic reminder delivery.`,
      scheduledAt: scheduledAt.toISOString(),
      setName: "Scheduled test",
      url: "/",
      segmentLabels: ["Hosted push test"],
      triggerLabels: [`${delayMinutes}-minute automatic test`]
    });
    const nextPlan = buildReminderPlanRecord(
      existing,
      subscriptionRecord,
      endpoint,
      existing?.savedSets || [],
      [...(existing?.jobs || []), testJob]
    );
    const nextPlans = existing
      ? plans.map((item) => (item.endpoint === endpoint ? nextPlan : item))
      : [nextPlan, ...plans];

    await writeReminderPlans(nextPlans);
    sendJson(response, 200, {
      ok: true,
      jobId: testJob.id,
      scheduledAt: testJob.scheduledAt,
      delayMinutes
    });
  } catch (error) {
    sendJson(response, 400, {
      error: "Unable to schedule the hosted push test.",
      details: error.message
    });
  }
}

async function handlePushTest(request, response) {
  if (request.method !== "POST") {
    sendJson(response, 405, { error: "Method not allowed." });
    return;
  }

  if (refuseWebReminders(response)) {
    return;
  }

  const config = getPushConfig();
  if (!config.enabled) {
    sendJson(response, 503, {
      error: "Web push is not configured yet.",
      details: "Set VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, and VAPID_SUBJECT, then install the web-push package."
    });
    return;
  }

  try {
    const body = JSON.parse(await readRequestBody(request));
    const endpoint = body.endpoint || "";
    const subscriptions = await readPushSubscriptions();
    const subscriptionRecord = subscriptions.find((item) => item.endpoint === endpoint);

    if (!subscriptionRecord) {
      sendJson(response, 404, { error: "Push subscription not found for that device." });
      return;
    }

    const payload = JSON.stringify({
      title: body.title || "Curb Alerts",
      body: body.body || "Test alert from your Sloan's Lake pilot.",
      url: body.url || "/",
      tag: body.tag || `test-${Date.now()}`
    });

    await config.webPush.sendNotification(
      {
        endpoint: subscriptionRecord.endpoint,
        keys: subscriptionRecord.keys
      },
      payload
    );

    sendJson(response, 200, { ok: true });
  } catch (error) {
    sendJson(response, 502, {
      error: "Unable to send the test push right now.",
      details: error.message
    });
  }
}

// The website sends no sweep reminders: they are what the iPhone app sells (public/cities.js,
// webReminders). Signing a browser up for them answers 410, and the dispatcher sends nothing.
function areWebRemindersOff() {
  return cityRegistry.getActiveCity().webReminders === false;
}

function refuseWebReminders(response) {
  if (!areWebRemindersOff()) {
    return false;
  }

  sendJson(response, 410, { error: "Sweep reminders are in the Curb Alerts iPhone app. The map on this website is still free." });
  return true;
}

// iPhone devices reachable by Apple push (lib/apns.js). Stored in the push-subscriptions collection
// as `apns://<token>` so the account join and the deletion cascade treat them like any device; they
// never carry a reminder plan, so the web-push dispatcher passes over them. Sweep reminders stay on
// the phone. This is for news the phone could not have scheduled in advance, such as a snow
// emergency.
//
// Registration is open, like the web-push one it sits beside: a device token is per install and the
// app registers before anyone signs in. A caller inventing tokens gains nothing, since Apple refuses
// them on the first send and the broadcast deletes them. The rate limit only keeps the collection
// from being flooded between sends.
const apnsRegistrationRateWindow = new Map();
const APNS_REGISTRATIONS_PER_MINUTE = 20;

function isApnsRegistrationRateLimited(request) {
  const minute = Math.floor(Date.now() / 60000);
  const address = getRequestIp(request);
  const entry = apnsRegistrationRateWindow.get(address);
  if (!entry || entry.minute !== minute) {
    if (apnsRegistrationRateWindow.size > 10000) {
      apnsRegistrationRateWindow.clear();
    }
    apnsRegistrationRateWindow.set(address, { minute, count: 1 });
    return false;
  }

  entry.count += 1;
  return entry.count > APNS_REGISTRATIONS_PER_MINUTE;
}

// A curb id is "<street way>:<side>" in the page's own terms. Capped and filtered rather than trusted,
// since registration is open: an unbounded list would let one caller bloat every broadcast's filter.
// A target list is allowed to be far longer: a snow emergency's Day 1 is every snow-route curb in a
// city, thousands of them, and the only limit that matters there is the request body's.
const MAX_WATCHED_CURBS = 1000;
const MAX_TARGET_CURBS = 100000;

function normalizeWatchedCurbIds(value, limit = MAX_WATCHED_CURBS) {
  if (!Array.isArray(value)) {
    return null;
  }

  const ids = value.map((id) => String(id || "").trim()).filter((id) => id && id.length <= 200);
  return [...new Set(ids)].slice(0, limit);
}

// The account on the record is whichever one the app is signed into as it registers, including none:
// the app registers again whenever its session changes, so signing out unlinks the phone.
async function handleApnsRegistration(request, response) {
  if (request.method !== "POST") {
    sendJson(response, 405, { error: "Method not allowed." });
    return;
  }

  if (isApnsRegistrationRateLimited(request)) {
    sendJson(response, 429, { error: "Too many registrations. Try again in a minute." });
    return;
  }

  let body = null;
  try {
    body = JSON.parse(await readRequestBody(request));
  } catch {
    sendJson(response, 400, { error: "Invalid registration payload." });
    return;
  }

  const token = apns.normalizeDeviceToken(body.token);
  if (!token) {
    sendJson(response, 400, { error: "A valid APNs device token is required." });
    return;
  }

  // iOS can hand the same install a new token. Replacing the old record rather than adding beside it
  // keeps one phone from receiving every broadcast twice until Apple retires the old token.
  const previousToken = apns.normalizeDeviceToken(body.previousToken);
  const endpoint = apns.buildApnsEndpoint(token);
  const retired = new Set([endpoint, previousToken ? apns.buildApnsEndpoint(previousToken) : ""]);

  const { account } = await resolveSession(request);
  const subscriptions = await readPushSubscriptions();
  const existing = subscriptions.find((item) => retired.has(item.endpoint));
  const now = new Date().toISOString();
  const record = {
    id: existing?.id || `apns_${crypto.randomBytes(8).toString("hex")}`,
    transport: "apns",
    endpoint,
    apnsEnvironment: apns.normalizeEnvironment(body.environment),
    accountId: account?.id || null,
    appVersion: productEvents.normalizeAppVersion(body.appVersion),
    // The curbs this phone has reminders on, by id - what a targeted alert is matched against. A
    // registration that says nothing about them keeps the list already held.
    watchedCurbIds: normalizeWatchedCurbIds(body.watchedCurbIds) || existing?.watchedCurbIds || [],
    // Whether this phone's reminders are paid for (lib/snow.js decides what that means for an alert).
    // A registration that says nothing keeps what was held, so an older build cannot erase it.
    reminderAccess: snow.normalizeReminderAccess(body.reminderAccess) || existing?.reminderAccess || null,
    // Apple's id for this phone's subscription: what a notification from Apple is matched to. Like
    // `reminderAccess`, a registration that omits it keeps the one already held.
    appleOriginalTransactionId:
      appStoreNotifications.normalizeOriginalTransactionId(body.reminderAccess?.originalTransactionId) ||
      existing?.appleOriginalTransactionId ||
      "",
    lastAppleNotification: existing?.lastAppleNotification || null,
    createdAt: existing?.createdAt || now,
    updatedAt: now
  };

  await writePushSubscriptions([record, ...subscriptions.filter((item) => !retired.has(item.endpoint))]);
  sendJson(response, 201, { ok: true });
}

// App Store Server Notifications: Apple tells us the moment a subscription's payment fails, lapses or
// is refunded, which a closed app never learns. The body is trusted only after lib/app-store-
// notifications.js has checked Apple's signature chain. Each phone holding that subscription has its
// access corrected from Apple's own account of it, and is pushed a warning where the change is one
// the driver did not choose. Always answers 200 for a message that verified, even if no phone matches
// it (Apple retries anything else), and 400 for one that did not.
//
// Configure the URL in App Store Connect (App Information > App Store Server Notifications) for both
// Production and Sandbox: https://www.curbalerts.co/api/apple/notifications
async function handleAppleNotification(request, response) {
  if (request.method !== "POST") {
    sendJson(response, 405, { error: "Method not allowed." });
    return;
  }

  let notification;
  try {
    const body = JSON.parse(await readRequestBody(request));
    notification = appStoreNotifications.parseNotification(body.signedPayload, appStoreNotificationOptions);
  } catch (error) {
    console.warn(`Refused an App Store notification: ${error.message}`);
    sendJson(response, 400, { error: "Invalid notification." });
    return;
  }

  const { access, notice } = appStoreNotifications.interpretNotification(notification);
  if (!notification.originalTransactionId || (!access && !notice)) {
    sendJson(response, 200, { ok: true, matched: 0, notified: 0 });
    return;
  }

  const subscriptions = await readPushSubscriptions();
  const matched = subscriptions.filter(
    (device) => device.transport === "apns" && device.appleOriginalTransactionId === notification.originalTransactionId
  );
  // Apple can redeliver, and deliveries can arrive out of order: an event no newer than the last one
  // applied to a phone changes nothing and sends nothing.
  const fresh = matched.filter((device) => {
    const last = device.lastAppleNotification;
    if (!last) {
      return true;
    }
    return last.uuid !== notification.uuid && (!last.signedAt || !notification.signedAt || notification.signedAt > last.signedAt);
  });

  for (const device of fresh) {
    if (access) {
      device.reminderAccess = access;
    }
    device.lastAppleNotification = { uuid: notification.uuid, type: notification.type, signedAt: notification.signedAt };
  }
  if (fresh.length > 0) {
    await writePushSubscriptions(subscriptions);
  }

  let notified = 0;
  const config = apns.getApnsConfig();
  if (notice && fresh.length > 0 && config.enabled) {
    const results = await sendApnsToDevices(config, fresh, () =>
      apns.buildAlertPayload({ ...notice, url: "/", timeSensitive: true })
    );
    notified = results.sent;
  }

  sendJson(response, 200, { ok: true, matched: fresh.length, notified });
}

// The server pins Apple's root. A test signs with a throwaway chain, so it names that chain's root
// here; the variable is set only by tests, like DATA_DIR, and nothing deploys it.
const appStoreNotificationOptions = process.env.APP_STORE_TEST_ROOT_SHA256
  ? { rootFingerprints: [process.env.APP_STORE_TEST_ROOT_SHA256.toLowerCase()] }
  : {};

// Sends one payload per phone and tidies up after Apple: a token it calls dead is removed from the
// collection. `payloadFor(device)` lets a caller word the message for each phone (a snow alert names
// the street it is about). `sentEndpoints` is who it reached, for a later "cancelled".
async function sendApnsToDevices(config, devices, payloadFor) {
  const results = { deviceCount: devices.length, sent: 0, failed: 0, removed: 0, errors: {}, sentEndpoints: [] };
  const deadEndpoints = new Set();

  for (const device of devices) {
    const result = await apns.sendApnsNotification({
      config,
      token: device.endpoint.slice("apns://".length),
      environment: device.apnsEnvironment,
      payload: payloadFor(device)
    });

    if (result.outcome === "sent") {
      results.sent += 1;
      results.sentEndpoints.push(device.endpoint);
      continue;
    }

    if (result.outcome === "dead-token") {
      deadEndpoints.add(device.endpoint);
      results.removed += 1;
    } else {
      results.failed += 1;
    }
    const label = result.reason || `HTTP ${result.status}`;
    results.errors[label] = (results.errors[label] || 0) + 1;
  }

  if (deadEndpoints.size) {
    // Re-read rather than writing back the list read before the sends: a phone that registered while
    // the sends ran must not be erased by them.
    const current = await readPushSubscriptions();
    await writePushSubscriptions(current.filter((item) => !deadEndpoints.has(item.endpoint)));
  }

  return results;
}

// Sends one alert to the iPhones it is relevant to. Behind the admin token; there is no version of
// this a stranger should be able to call. `dryRun` reports who would receive it without sending.
//
// Every send names its audience, and there is deliberately no default. `curbIds` reaches only the
// phones watching at least one of those curbs - the normal case, and what a snow emergency will use.
// `everyone: true` reaches every phone and has to be asked for by name, for the rare message that
// genuinely concerns everybody. `tokens` narrows either to named phones, for testing.
//
// Nothing here checks a subscription. The only caller today is a person deciding to send something,
// and whether a given kind of alert is part of what is sold is a decision to make when that kind of
// alert exists.
async function handleApnsBroadcast(request, response) {
  if (request.method !== "POST") {
    sendJson(response, 405, { error: "Method not allowed." });
    return;
  }

  if (!hasAdminAccess(request)) {
    sendJson(response, 403, { error: "Not authorized." });
    return;
  }

  let body = null;
  try {
    body = JSON.parse(await readRequestBody(request));
  } catch {
    sendJson(response, 400, { error: "Invalid broadcast payload." });
    return;
  }

  const title = String(body.title || "").trim();
  const message = String(body.body || "").trim();
  if (!title || !message) {
    sendJson(response, 400, { error: "A title and a body are both required." });
    return;
  }

  const targetCurbIds = normalizeWatchedCurbIds(body.curbIds, MAX_TARGET_CURBS);
  const everyone = body.everyone === true;
  if (everyone === Boolean(targetCurbIds && targetCurbIds.length)) {
    sendJson(response, 400, {
      error: "Name the audience: curbIds for the phones watching those curbs, or everyone: true. Not both."
    });
    return;
  }

  const targetCurbs = everyone ? null : new Set(targetCurbIds);
  const onlyTokens = Array.isArray(body.tokens)
    ? new Set(body.tokens.map(apns.normalizeDeviceToken).filter(Boolean))
    : null;
  const devices = (await readPushSubscriptions()).filter(
    (item) =>
      item.transport === "apns" &&
      (!targetCurbs || (item.watchedCurbIds || []).some((id) => targetCurbs.has(id))) &&
      (!onlyTokens || onlyTokens.has(item.endpoint.slice("apns://".length))) &&
      (!body.environment || item.apnsEnvironment === apns.normalizeEnvironment(body.environment))
  );

  if (body.dryRun) {
    sendJson(response, 200, { dryRun: true, deviceCount: devices.length });
    return;
  }

  const config = apns.getApnsConfig();
  if (!config.enabled) {
    sendJson(response, 503, { error: "Apple push is not configured.", details: config.reason });
    return;
  }

  const payload = apns.buildAlertPayload({
    title,
    body: message,
    url: body.url,
    timeSensitive: body.timeSensitive === true
  });
  const results = await sendApnsToDevices(config, devices, () => payload);

  const { sentEndpoints, ...publicResults } = results;
  sendJson(response, 200, publicResults);
}

// Snow emergencies (lib/snow.js decides what to say and to whom; this stores, schedules and sends).
//
// Nothing here declares one on its own. A person confirms a declaration through the admin route
// (`npm run snow`), and only then does the timeline start. The dispatcher sits on the same 60 second
// tick as the reminder plans and writes a message's id down *before* sending it, so a restart or an
// overlapping tick can never send one twice. The cost is that a crash mid-send loses the rest of that
// one message rather than repeating the start of it, which is the right way round for an alert people
// act on: a second "move your car" is noise, and the next message in the timeline still goes.
let snowCurbIndexPromise = null;
let snowDispatchRunning = false;

// The published curbs, read once and held: 4.5 MB of JSON is not something to parse every minute.
function getSnowCurbIndex() {
  if (!snowCurbIndexPromise) {
    snowCurbIndexPromise = fs
      .readFile(SNOW_INVENTORY_FILE, "utf8")
      .then((text) => snow.buildCurbIndex(JSON.parse(text)))
      .catch((error) => {
        snowCurbIndexPromise = null;
        throw error;
      });
  }

  return snowCurbIndexPromise;
}

function findActiveSnowEmergency(records, city) {
  return records.find((record) => record.city === city && record.status === "active") || null;
}

// A phone reachable by Apple push, narrowed to named tokens when the emergency was declared for a
// test (`--token=`), so the end-to-end check on a real phone cannot reach anyone else.
function snowRecipients(devices, record) {
  const only = Array.isArray(record.onlyTokens) && record.onlyTokens.length ? new Set(record.onlyTokens) : null;
  return devices.filter(
    (device) => device.transport === "apns" && (!only || only.has(device.endpoint.slice("apns://".length)))
  );
}

// Snow alerts are part of what is sold, so a message goes to a phone only if its subscription covers
// the moment the message is due. A declaration limited to named tokens skips that check: the person
// who typed `--token=` chose the phone, and the end-to-end test has to work on an unsubscribed one.
function audienceForSnowMessage(message, devices, curbIndex, record = {}) {
  const testing = Array.isArray(record.onlyTokens) && record.onlyTokens.length > 0;
  return devices
    .filter((device) => testing || snow.isCoveredAt(device.reminderAccess, message.at))
    .map((device) => ({ device, matched: snow.matchedCurbIds(message, device.watchedCurbIds, curbIndex) }))
    .filter((entry) => entry.matched.length > 0);
}

// A declaration for named test tokens is one the author chose to send to a phone whatever its
// subscription, so it never adds a "your alerts are off" notice for anyone.
function lapsedSnowWatchers(devices, record, message, curbIndex) {
  const testing = Array.isArray(record.onlyTokens) && record.onlyTokens.length > 0;
  return testing ? [] : devices.filter((device) => snow.isLapsedWatcher(device, message.at, curbIndex));
}

function describeSnowTimeline(record, devices, curbIndex, now = Date.now()) {
  const sent = new Set(record.sentMessageIds || []);
  const due = new Set(snow.dueMessages(record, now).map((message) => message.id));
  return snow.buildTimeline(record).map((message) => ({
    id: message.id,
    at: message.at,
    audienceCount: audienceForSnowMessage(message, devices, curbIndex, record).length,
    ...(message.id === "declared" ? { lapsedCount: lapsedSnowWatchers(devices, record, message, curbIndex).length } : {}),
    state: sent.has(message.id) ? "sent" : due.has(message.id) ? "due" : new Date(message.at).getTime() > now ? "pending" : "stale"
  }));
}

async function updateSnowEmergency(id, change) {
  const records = await readSnowEmergencies();
  const record = records.find((item) => item.id === id);
  if (!record) {
    return null;
  }

  change(record);
  await writeSnowEmergencies(records);
  return record;
}

async function sendSnowMessage(config, record, message, curbIndex) {
  const devices = snowRecipients(await readPushSubscriptions(), record);
  const audience = audienceForSnowMessage(message, devices, curbIndex, record);
  const byEndpoint = new Map(audience.map((entry) => [entry.device.endpoint, entry.matched]));
  const results = await sendApnsToDevices(
    config,
    audience.map((entry) => entry.device),
    (device) => {
      const copy = snow.composeMessage(message, {
        street: snow.singleStreet(byEndpoint.get(device.endpoint), curbIndex),
        curbs: byEndpoint.get(device.endpoint).map((id) => curbIndex.get(id)).filter(Boolean),
        declaredAt: record.declaredAt,
        day1Date: record.day1Date
      });
      return apns.buildAlertPayload({ ...copy, url: snow.SNOW_URL, timeSensitive: true });
    }
  );

  await updateSnowEmergency(record.id, (current) => {
    current.notifiedEndpoints = [...new Set([...(current.notifiedEndpoints || []), ...results.sentEndpoints])];
  });

  // Watchers whose subscription has lapsed are told once, with the declaration, that their alerts are
  // off. They are not added to `notifiedEndpoints`: a later cancellation has nothing to say to them.
  if (message.id === "declared") {
    const lapsed = lapsedSnowWatchers(devices, record, message, curbIndex);
    const lapsedResults = await sendApnsToDevices(config, lapsed, () =>
      apns.buildAlertPayload({ ...snow.composeLapsedNotice(), url: snow.SNOW_URL, timeSensitive: true })
    );
    results.lapsed = lapsedResults.sent;
    results.failed += lapsedResults.failed;
  }
  return results;
}

async function dispatchDueSnowMessages() {
  if (snowDispatchRunning) {
    return [];
  }

  snowDispatchRunning = true;
  const sentSummaries = [];
  try {
    const config = apns.getApnsConfig();
    if (!config.enabled) {
      return sentSummaries;
    }

    for (const record of await readSnowEmergencies()) {
      const due = snow.dueMessages(record);
      if (due.length === 0) {
        continue;
      }

      const curbIndex = await getSnowCurbIndex();
      for (const message of due) {
        await updateSnowEmergency(record.id, (current) => {
          current.sentMessageIds = [...(current.sentMessageIds || []), message.id];
        });
        const results = await sendSnowMessage(config, record, message, curbIndex);
        const { sentEndpoints, ...summary } = results;
        sentSummaries.push({ id: message.id, ...summary });
      }
    }
  } finally {
    snowDispatchRunning = false;
  }

  return sentSummaries;
}

// Watching the city's notice banner for a snow emergency (lib/snow-notices.js). Every five minutes the
// file is fetched; a notice that mentions one and has not been seen before is emailed to the author
// with the command that confirms it. It never declares anything. A notice is remembered only once
// the email has been handed on, so a failed send is tried again rather than lost, and a failed fetch
// only logs, once, and once more when it recovers. `SNOW_NOTICE_URL=off` turns it off (the tests).
const SNOW_NOTICE_POLL_INTERVAL_MS = 5 * 60 * 1000;
const SNOW_NOTICE_RECIPIENT = "support@curbalerts.co";
const SNOW_NOTICE_USER_AGENT = "CurbAlerts/1.0 (+https://www.curbalerts.co; support@curbalerts.co)";
let snowNoticePollRunning = false;
let snowNoticeFeedFailing = false;
let snowNoticeLastSignature = "";

function getSnowNoticeUrl() {
  const configured = process.env.SNOW_NOTICE_URL;
  return configured === undefined || configured === "" ? snowNotices.NOTICE_FEED_URL : configured;
}

async function pollSnowNotices() {
  const feedUrl = getSnowNoticeUrl();
  if (feedUrl === "off" || snowNoticePollRunning) {
    return { checked: false };
  }

  snowNoticePollRunning = true;
  try {
    let feed;
    let raw;
    try {
      const reply = await fetch(feedUrl, {
        headers: { "User-Agent": SNOW_NOTICE_USER_AGENT, Accept: "application/json" },
        signal: AbortSignal.timeout(15000)
      });
      if (!reply.ok) {
        throw new Error(`HTTP ${reply.status}`);
      }
      raw = await reply.text();
      feed = JSON.parse(raw);
    } catch (error) {
      if (!snowNoticeFeedFailing) {
        console.warn(`Could not read the Minneapolis notice banner: ${error.message}`);
      }
      snowNoticeFeedFailing = true;
      return { checked: false };
    }

    if (snowNoticeFeedFailing) {
      console.log("The Minneapolis notice banner is readable again.");
      snowNoticeFeedFailing = false;
    }

    // Record the banner's real shape the first time it carries anything, since it was empty when this
    // was written and nobody knows what an emergency looks like in it.
    const texts = snowNotices.extractNoticeTexts(feed);
    const signature = texts.join("\n");
    if (signature !== snowNoticeLastSignature) {
      snowNoticeLastSignature = signature;
      if (texts.length > 0) {
        console.log(`Minneapolis notice banner now reads: ${raw.slice(0, 1500)}`);
      }
    }

    const mentions = snowNotices.findSnowEmergencyNotices(feed);
    const seen = new Set((await readSnowNotices()).map((record) => record.key));
    const fresh = mentions.filter((text) => !seen.has(snowNotices.noticeKey(text)));
    if (fresh.length === 0) {
      return { checked: true, emailed: false };
    }

    const result = await mailer.sendEmail(
      mailer.buildSnowNoticeEmail({
        to: SNOW_NOTICE_RECIPIENT,
        notices: fresh,
        command: snowNotices.buildDeclareCommand(),
        rawSample: raw.slice(0, 1500)
      }),
      { outboxPath: EMAIL_OUTBOX_FILE }
    );
    if (result.via === "discarded") {
      console.warn("A Minneapolis snow emergency notice was seen but email is not configured, so nobody was told.");
      return { checked: true, emailed: false };
    }

    const at = new Date().toISOString();
    await writeSnowNotices([
      ...(await readSnowNotices()),
      ...fresh.map((text) => ({ key: snowNotices.noticeKey(text), text, firstSeenAt: at }))
    ]);
    return { checked: true, emailed: true };
  } finally {
    snowNoticePollRunning = false;
  }
}

function publicSnowEmergency(record) {
  return {
    id: record.id,
    city: record.city,
    day1Date: record.day1Date,
    status: record.status,
    declaredAt: record.declaredAt,
    timeline: snow.buildTimeline(record).map(({ id, at }) => ({ id, at })),
    // When each day's parking ban takes effect. The page's banner reads these rather than doing
    // time-zone arithmetic of its own.
    bans: [1, 2, 3].map((day) => ({ day, at: snow.banInstant(record.day1Date, day).toISOString() }))
  };
}

// GET is public and carries no one's data: whether an emergency is active and when its days fall,
// which is what the page's banner needs and what the city itself announces. POST is the admin's.
async function handleSnowEmergency(request, response, url) {
  if (request.method === "GET") {
    const city = String(url.searchParams.get("city") || "minneapolis");
    const active = findActiveSnowEmergency(await readSnowEmergencies(), city);
    sendJson(response, 200, { city, active: Boolean(active), emergency: active ? publicSnowEmergency(active) : null });
    return;
  }

  if (request.method !== "POST") {
    sendJson(response, 405, { error: "Method not allowed." });
    return;
  }

  if (!hasAdminAccess(request)) {
    sendJson(response, 403, { error: "Not authorized." });
    return;
  }

  let body = null;
  try {
    body = JSON.parse(await readRequestBody(request));
  } catch {
    sendJson(response, 400, { error: "Invalid snow emergency payload." });
    return;
  }

  const city = String(body.city || "minneapolis");
  if (cityRegistry.getCity(city)?.kind !== "snow") {
    sendJson(response, 400, { error: `${city} is not a snow emergency city.` });
    return;
  }

  const records = await readSnowEmergencies();
  const active = findActiveSnowEmergency(records, city);
  const curbIndex = await getSnowCurbIndex();
  const config = apns.getApnsConfig();
  const onlyTokens = Array.isArray(body.tokens) ? body.tokens.map(apns.normalizeDeviceToken).filter(Boolean) : [];

  if (body.action === "declare") {
    if (!snow.isDateText(body.day1Date)) {
      sendJson(response, 400, { error: "day1Date must be a date, YYYY-MM-DD: the day Day 1 begins." });
      return;
    }

    // Day 1 is today or within a couple of days. Further off is a typo, and a sent alert cannot be
    // taken back.
    const today = snow.localDateText(new Date());
    if (body.day1Date < snow.addDays(today, -1) || body.day1Date > snow.addDays(today, 3)) {
      sendJson(response, 400, { error: `day1Date ${body.day1Date} is not within a few days of today (${today}).` });
      return;
    }

    if (active && active.day1Date !== body.day1Date) {
      sendJson(response, 409, { error: `An emergency for ${active.day1Date} is already active. Cancel it first.` });
      return;
    }

    if (active) {
      sendJson(response, 200, { alreadyActive: true, emergency: publicSnowEmergency(active) });
      return;
    }

    const record = {
      id: `snow_${crypto.randomBytes(8).toString("hex")}`,
      city,
      day1Date: body.day1Date,
      status: "active",
      declaredAt: new Date().toISOString(),
      sentMessageIds: [],
      notifiedEndpoints: [],
      ...(onlyTokens.length ? { onlyTokens } : {})
    };

    if (body.dryRun) {
      const devices = snowRecipients(await readPushSubscriptions(), record);
      sendJson(response, 200, { dryRun: true, deviceCount: devices.length, timeline: describeSnowTimeline(record, devices, curbIndex) });
      return;
    }

    if (!config.enabled) {
      sendJson(response, 503, { error: "Apple push is not configured.", details: config.reason });
      return;
    }

    await writeSnowEmergencies([record, ...records]);
    // The declaration message goes now rather than on the next tick: the person who confirmed it is
    // watching for it.
    const sent = await dispatchDueSnowMessages();
    const saved = findActiveSnowEmergency(await readSnowEmergencies(), city);
    const devices = snowRecipients(await readPushSubscriptions(), saved);
    sendJson(response, 201, { emergency: publicSnowEmergency(saved), sent, timeline: describeSnowTimeline(saved, devices, curbIndex) });
    return;
  }

  if (body.action === "cancel") {
    if (!active) {
      sendJson(response, 404, { error: `No active snow emergency for ${city}.` });
      return;
    }

    const registered = new Set((await readPushSubscriptions()).map((device) => device.endpoint));
    const told = (active.notifiedEndpoints || []).filter((endpoint) => registered.has(endpoint));
    if (body.dryRun) {
      sendJson(response, 200, { dryRun: true, deviceCount: told.length, emergency: publicSnowEmergency(active) });
      return;
    }

    if (!config.enabled) {
      sendJson(response, 503, { error: "Apple push is not configured.", details: config.reason });
      return;
    }

    await updateSnowEmergency(active.id, (current) => {
      current.status = "cancelled";
      current.cancelledAt = new Date().toISOString();
    });
    // One message, to the phones that were told there was an emergency and to nobody else.
    const devices = (await readPushSubscriptions()).filter((device) => told.includes(device.endpoint));
    const message = { id: "cancelled", audience: "any" };
    const results = await sendApnsToDevices(config, devices, () =>
      apns.buildAlertPayload({ ...snow.composeMessage(message), url: snow.SNOW_URL, timeSensitive: true })
    );
    const { sentEndpoints, ...summary } = results;
    sendJson(response, 200, { cancelled: true, ...summary });
    return;
  }

  sendJson(response, 400, { error: 'action must be "declare" or "cancel".' });
}

// Anonymous funnel counts (lib/events.js). Increments are held here and written once a minute, so a
// busy evening does not rewrite the collection on every tap. A crash loses at most a minute of
// counts, which analytics can afford and a reminder could not.
let pendingEventCounts = new Map();
// Per-address request counts for the current minute, to keep one caller from inflating the numbers.
// Memory only and never written anywhere: the address is used to refuse, not to record.
const eventRateWindow = new Map();
const EVENT_RATE_LIMIT_PER_MINUTE = 120;

function isEventRateLimited(request) {
  const minute = Math.floor(Date.now() / 60000);
  const address = getRequestIp(request);
  const entry = eventRateWindow.get(address);
  if (!entry || entry.minute !== minute) {
    if (eventRateWindow.size > 10000) {
      eventRateWindow.clear();
    }
    eventRateWindow.set(address, { minute, count: 1 });
    return false;
  }

  entry.count += 1;
  return entry.count > EVENT_RATE_LIMIT_PER_MINUTE;
}

async function flushEventCounts() {
  if (pendingEventCounts.size === 0) {
    return;
  }

  const batch = pendingEventCounts;
  pendingEventCounts = new Map();
  try {
    await writeEventCounts(productEvents.mergeCounts(await readEventCounts(), batch));
  } catch (error) {
    // Put the batch back rather than drop it; the next flush tries again.
    for (const [key, count] of batch) {
      pendingEventCounts.set(key, (pendingEventCounts.get(key) || 0) + count);
    }
    console.error(`Unable to save event counts: ${error.message}`);
  }
}

async function handleEvents(request, response, url) {
  if (request.method === "POST") {
    if (isEventRateLimited(request)) {
      sendJson(response, 429, { error: "Too many events." });
      return;
    }

    let body;
    try {
      body = JSON.parse(await readRequestBody(request));
    } catch {
      sendJson(response, 400, { error: "Expected a JSON body." });
      return;
    }

    const event = productEvents.normalizeEvent(body);
    if (!event) {
      sendJson(response, 400, { error: "Unknown event." });
      return;
    }

    const key = productEvents.countKey(productEvents.denverDay(), event);
    pendingEventCounts.set(key, (pendingEventCounts.get(key) || 0) + 1);
    sendJson(response, 202, { ok: true });
    return;
  }

  if (request.method === "GET") {
    if (!hasAdminAccess(request)) {
      sendJson(response, 403, { error: "Not authorized." });
      return;
    }

    // Includes what has not been written yet, so a count is visible the moment it is made.
    const days = Math.min(Math.max(Number(url.searchParams.get("days")) || 30, 1), 366);
    const since = productEvents.denverDay(new Date(Date.now() - (days - 1) * 24 * 60 * 60 * 1000));
    const rows = productEvents.mergeCounts(await readEventCounts(), pendingEventCounts).filter((row) => row.day >= since);
    sendJson(response, 200, { since, rows, funnel: productEvents.summarizeFunnel(rows) });
    return;
  }

  sendJson(response, 405, { error: "Method not allowed." });
}

async function dispatchDueReminderPlans() {
  const config = getPushConfig();
  if (!config.enabled || areWebRemindersOff()) {
    return;
  }

  const [plans, subscriptions] = await Promise.all([readReminderPlans(), readPushSubscriptions()]);
  const subscriptionsByEndpoint = new Map(subscriptions.map((subscription) => [subscription.endpoint, subscription]));
  const now = Date.now();
  let changed = false;

  for (const plan of plans) {
    const subscription = subscriptionsByEndpoint.get(plan.endpoint);
    if (!subscription) {
      continue;
    }

    for (const job of plan.jobs || []) {
      if (job.sentAt) {
        continue;
      }

      const scheduledTime = new Date(job.scheduledAt).getTime();
      if (Number.isNaN(scheduledTime) || scheduledTime > now) {
        continue;
      }

      try {
        await config.webPush.sendNotification(
          {
            endpoint: subscription.endpoint,
            keys: subscription.keys
          },
          JSON.stringify({
            title: job.title,
            body: job.body,
            url: job.url || "/",
            tag: job.id
          })
        );
        job.sentAt = new Date().toISOString();
        changed = true;
      } catch (error) {
        console.error(`Unable to deliver reminder job ${job.id}: ${error.message}`);
      }
    }

    const thirtyDaysAgo = now - 30 * 24 * 60 * 60 * 1000;
    const originalLength = plan.jobs.length;
    plan.jobs = (plan.jobs || []).filter((job) => {
      const scheduledTime = new Date(job.scheduledAt).getTime();
      return !job.sentAt || Number.isNaN(scheduledTime) || scheduledTime >= thirtyDaysAgo;
    });
    if (plan.jobs.length !== originalLength) {
      changed = true;
    }
  }

  if (changed) {
    await writeReminderPlans(plans);
  }
}

// Compressible text assets. The inventory payload is ~12 MB of JSON that gzips to about a
// tenth of that, which is the single largest thing standing between a visitor and a drawn map.
const COMPRESSIBLE_TYPES = new Set([
  "text/html",
  "text/css",
  "application/javascript",
  "text/javascript",
  "application/json",
  "image/svg+xml",
  "application/manifest+json"
]);

// Compressing 12 MB on every request would trade transfer time for server CPU, and public/ is
// static for the life of the process, so each (file, encoding) pair is compressed once and kept.
// The cache is keyed on mtime so a rebuilt payload is never served from a stale entry.
const compressedAssetCache = new Map();

// Reads and compresses only on a miss. The stat comes first so a cache hit never touches the
// 11 MB payload at all -- reading it into memory to then discard it would cost more than the
// compression does, and the free Render instance this runs on has 512 MB to work with.
async function readCompressedAsset(filePath, encoding) {
  const { mtimeMs } = await fs.stat(filePath);
  const key = `${filePath}:${encoding}`;
  const cached = compressedAssetCache.get(key);
  if (cached && cached.mtimeMs === mtimeMs) {
    return cached.body;
  }

  const file = await fs.readFile(filePath);
  const compress = encoding === "br" ? zlib.brotliCompress : zlib.gzip;
  const options = encoding === "br"
    ? { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } }
    : { level: 6 };
  const body = await new Promise((resolve, reject) => {
    compress(file, options, (error, result) => (error ? reject(error) : resolve(result)));
  });

  compressedAssetCache.set(key, { mtimeMs, body });
  return body;
}

// Brotli first, gzip second, uncompressed if the client offers neither. A bare substring test
// would read "br;q=0" -- a client explicitly refusing brotli -- as an offer of it, so parse the
// tokens and drop anything weighted to zero.
function pickEncoding(acceptEncoding) {
  const offered = new Set();
  for (const part of String(acceptEncoding || "").toLowerCase().split(",")) {
    const [token, ...parameters] = part.trim().split(";");
    const quality = parameters
      .map((parameter) => /^\s*q=([\d.]+)\s*$/.exec(parameter))
      .find(Boolean);
    if (quality && Number(quality[1]) <= 0) {
      continue;
    }
    if (token.trim()) {
      offered.add(token.trim());
    }
  }

  if (offered.has("br")) return "br";
  if (offered.has("gzip")) return "gzip";
  return null;
}

async function serveStaticFile(response, pathname, { acceptEncoding = "", versioned = false } = {}) {
  const safePath = pathname === "/" ? "/index.html" : pathname;
  const filePath = path.join(PUBLIC_DIR, path.normalize(safePath));

  if (!filePath.startsWith(PUBLIC_DIR)) {
    sendText(response, 403, "Forbidden");
    return;
  }

  try {
    const extension = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[extension] || "application/octet-stream";
    const headers = { "Content-Type": contentType };

    if (extension === ".html") {
      headers["Cache-Control"] = "no-store, no-cache, must-revalidate";
    } else if (path.basename(filePath) === "sw.js") {
      headers["Cache-Control"] = "no-store, no-cache, must-revalidate";
    } else if (versioned) {
      // A "?v=" URL is immutable by construction: data/asset-version-lock.json and
      // test/static-cache-version.test.js make it a build failure for an asset's bytes to move
      // without its version moving too, so a year-long cache can never serve stale content.
      headers["Cache-Control"] = "public, max-age=31536000, immutable";
    } else if (extension === ".js" || extension === ".css" || extension === ".webmanifest" || extension === ".svg") {
      headers["Cache-Control"] = "public, max-age=300";
    }

    const baseType = contentType.split(";")[0].trim();
    const encoding = COMPRESSIBLE_TYPES.has(baseType) ? pickEncoding(acceptEncoding) : null;
    if (encoding) {
      // Read this before writing the head: a missing file has to reach the 404 below, not a
      // half-sent 200. fs.stat inside throws for one, the same way fs.readFile used to.
      const body = await readCompressedAsset(filePath, encoding);
      headers["Content-Encoding"] = encoding;
      headers.Vary = "Accept-Encoding";
      response.writeHead(200, headers);
      response.end(body);
      return;
    }

    // Read before writing the head, for the same reason as the compressed branch above: if this
    // throws for a missing file the catch has to be able to send a 404, and it cannot once a 200
    // has gone out. Getting this backwards crashed the process on any request for a missing
    // non-compressible asset -- a stray favicon.ico was enough.
    const file = await fs.readFile(filePath);
    response.writeHead(200, headers);
    response.end(file);
  } catch {
    // Belt and braces: a throw after the head is out cannot become a 404, and must not take the
    // process down with it either.
    if (response.headersSent) {
      response.end();
      return;
    }
    sendText(response, 404, "Not found");
  }
}

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, `http://${request.headers.host}`);

  if (url.pathname.startsWith("/api/")) {
    setApiCorsHeaders(request, response);
    if (request.method === "OPTIONS") {
      response.writeHead(204);
      response.end();
      return;
    }
  }

  if (url.pathname === "/api/health") {
    sendJson(response, 200, {
      ok: true,
      service: "denver-curb-alerts",
      date: new Date().toISOString()
    });
    return;
  }

  if (url.pathname === "/api/events") {
    await handleEvents(request, response, url);
    return;
  }

  if (url.pathname === "/api/denver/sweeping") {
    await handleDenverLookup(request, response, url);
    return;
  }

  if (url.pathname === "/api/subscriptions" || url.pathname.startsWith("/api/subscriptions/")) {
    await handleSubscriptions(request, response, url);
    return;
  }

  if (url.pathname === "/api/accounts") {
    await handleAccounts(request, response);
    return;
  }

  if (url.pathname === "/api/accounts/me") {
    await handleCurrentAccount(request, response);
    return;
  }

  if (url.pathname === "/api/accounts/me/verification") {
    await handleAccountVerification(request, response);
    return;
  }

  if (url.pathname === "/api/accounts/verify") {
    await handleEmailVerify(request, response);
    return;
  }

  if (url.pathname === "/api/password-resets") {
    await handlePasswordResets(request, response);
    return;
  }

  if (url.pathname === "/api/password-resets/confirm") {
    await handlePasswordResetConfirm(request, response);
    return;
  }

  if (url.pathname === "/api/email/config") {
    await handleEmailConfig(request, response);
    return;
  }

  if (url.pathname === "/api/accounts/me/password") {
    await handleAccountPassword(request, response);
    return;
  }

  if (url.pathname === "/api/accounts/me/library") {
    await handleAccountLibrary(request, response);
    return;
  }

  if (url.pathname === "/api/sessions") {
    await handleSessions(request, response);
    return;
  }

  if (url.pathname === "/api/push/config") {
    await handlePushConfig(response);
    return;
  }

  if (url.pathname === "/api/push/subscriptions") {
    await handlePushSubscriptions(request, response, url);
    return;
  }

  if (url.pathname === "/api/push/apns") {
    await handleApnsRegistration(request, response);
    return;
  }

  if (url.pathname === "/api/push/broadcast") {
    await handleApnsBroadcast(request, response);
    return;
  }

  if (url.pathname === "/api/apple/notifications") {
    await handleAppleNotification(request, response);
    return;
  }

  if (url.pathname === "/api/snow-emergency") {
    await handleSnowEmergency(request, response, url);
    return;
  }

  if (url.pathname === "/api/reminder-plans") {
    await handleReminderPlans(request, response, url);
    return;
  }

  if (url.pathname === "/api/issue-reports" || url.pathname.startsWith("/api/issue-reports/")) {
    await handleIssueReports(request, response, url);
    return;
  }

  if (url.pathname === "/api/push/schedule-test") {
    await handleScheduledPushTest(request, response);
    return;
  }

  if (url.pathname === "/api/push/test") {
    await handlePushTest(request, response);
    return;
  }

  await serveStaticFile(response, url.pathname, {
    acceptEncoding: request.headers["accept-encoding"],
    versioned: url.searchParams.has("v")
  });
});

server.listen(PORT, HOST, async () => {
  await initStorage();
  // After storage is up, so the counters come back from whichever backend initStorage settled on.
  // This is what stops a redeploy handing an attacker a fresh budget of guesses.
  await loadSignInAttempts();
  console.log(`Curb Alerts running at http://${HOST}:${PORT} using ${storageBackend} storage`);
  dispatchDueReminderPlans().catch((error) => {
    console.error(`Reminder dispatch failed during startup: ${error.message}`);
  });
  dispatchDueSnowMessages().catch((error) => {
    console.error(`Snow emergency dispatch failed during startup: ${error.message}`);
  });
  const pollNotices = () =>
    pollSnowNotices().catch((error) => {
      console.error(`Snow notice check failed: ${error.message}`);
    });
  pollNotices();
  setInterval(pollNotices, SNOW_NOTICE_POLL_INTERVAL_MS);
  setInterval(() => {
    dispatchDueReminderPlans().catch((error) => {
      console.error(`Reminder dispatch failed: ${error.message}`);
    });
    dispatchDueSnowMessages().catch((error) => {
      console.error(`Snow emergency dispatch failed: ${error.message}`);
    });
    flushEventCounts();
  }, REMINDER_DISPATCH_INTERVAL_MS);
});

// Render sends SIGTERM on every deploy. Saving the last minute of counts first means a deploy does
// not quietly erase part of a day's funnel.
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.once(signal, () => {
    flushEventCounts().finally(() => process.exit(0));
  });
}
