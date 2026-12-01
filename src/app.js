const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const session = require('express-session');
require('dotenv').config();

// Validate environment variables before starting
const { validateEnvironment } = require('./utils/environmentValidator');
validateEnvironment();

const connectDB = require('./config/database');
const { initializeSystemTools } = require('./config/systemTools');
const { initializeDefaultProviders } = require('./config/defaultProviders');
const { publicLimiter } = require('./middleware/rateLimiting');

// Initialize Passport
const passport = require('./config/passport');

const app = express();
const authRoutes = require('./routes/auth');
const organizationRoutes = require('./routes/organizations');
const providerRoutes = require('./routes/providers');
const proxyRoutes = require('./routes/proxy');
const toolRoutes = require('./routes/tools');
const statisticsRoutes = require('./routes/statistics');
const sessionRoutes = require('./routes/sessions');
const externalRoutes = require('./routes/external');
const campaignApiRoutes = require('./routes/campaignApi');
const vectorDatabaseRoutes = require('./routes/vectorDatabases');
const handoffRoutes = require('./routes/handoff');
const channelRoutes = require('./routes/channels');
const widgetRoutes = require('./routes/widget');
const externalOperatorRoutes = require('./routes/externalOperators');
const templateRoutes = require('./routes/templates');
const mailAccountRoutes = require('./routes/mailAccounts');

// Middleware
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    crossOriginEmbedderPolicy: false,
  })
);
app.set('trust proxy', true);
app.use(cors());
app.use(morgan('dev'));

// Session configuration for OAuth
app.use(
  session({
    secret: process.env.SESSION_SECRET || process.env.JWT_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: {
      secure: process.env.NODE_ENV === 'production',
      maxAge: 24 * 60 * 60 * 1000, // 24 hours
    },
  })
);
// Keep the exact bytes of signed request bodies: webhook signatures (Meta's
// X-Hub-Signature-256, Crafter's own X-Crafter-Signature) are computed over the
// raw body, and re-serialising the parsed JSON does not reproduce it. Only the
// signed endpoints need it (channel webhooks, connector triggers).
const SIGNED_PATHS = /\/channels\/webhooks\/|\/external\/connectors\/[^/]+\/trigger$/;
const captureRawBody = (req, _res, buf) => {
  if (buf && buf.length && SIGNED_PATHS.test((req.originalUrl || '').split('?')[0])) {
    req.rawBody = Buffer.from(buf);
  }
};
app.use(express.json({ limit: '50mb', verify: captureRawBody }));
// Initialize Passport middleware
app.use(passport.initialize());
app.use(passport.session());

app.use(express.urlencoded({ extended: true, verify: captureRawBody }));

app.use('/api/v1/auth', authRoutes);
app.use('/api/v1/organizations', organizationRoutes);
app.use('/api/v1/organizations', statisticsRoutes);
app.use('/api/v1/providers', providerRoutes);
app.use('/api/v1/proxy', proxyRoutes);
app.use('/api/v1/tools', toolRoutes);
app.use('/api/v1/sessions', sessionRoutes);
app.use('/api/v1/external', externalRoutes);
// Campaign configuration API: flows, connectors, participants, outbound, events, stats
app.use('/api/v1/external', campaignApiRoutes);
app.use('/api/v1', vectorDatabaseRoutes);
app.use('/api/v1/handoffs', handoffRoutes);
app.use('/api/v1/external', externalOperatorRoutes);
app.use('/api/v1/channels', channelRoutes);
app.use('/api/v1', templateRoutes);
app.use('/api/v1', mailAccountRoutes);

// Serve chat widget files
app.use('/widget', widgetRoutes);

// Conversations routes (for polling latest messages)
const conversationRouter = express.Router();
const handoffController = require('./controllers/handoffController');
const auth = require('./middleware/auth');

conversationRouter.get(
  '/conversations/:conversationId/messages/latest',
  auth,
  handoffController.getLatestMessages
);
app.use('/api/v1', conversationRouter);

// Connect to database, then run the idempotent data migrations
connectDB()
  .then(() => require('./services/startupMigrations').runStartupMigrations())
  .catch(err => console.error('Startup migrations failed:', err.message));

// Initialize system tools
initializeSystemTools().catch(console.error);

// Initialize default providers
initializeDefaultProviders().catch(console.error);

// Initialize background job processor for RAG indexing
console.log('🚀 Initializing RAG indexing job processor...');
require('./services/indexingJobProcessor');

// Initialize email pipeline (IMAP poller scheduler + ingest worker + outbound sender).
// Gated by EMAIL_PIPELINE_ENABLED so existing deployments stay unaffected.
// Safe to run in multi-instance setups — per-account locks + atomic queue claims
// + idempotency indexes prevent double processing.
try {
  require('./services/email').start();
} catch (err) {
  console.error('[EmailPipeline] failed to start:', err.message);
}

// Start the channel message debounce scheduler (WhatsApp/Telegram/Instagram/Messenger).
// Safe to run on every instance — buffered turns are claimed via an atomic Mongo
// findOneAndDelete, so exactly one instance ever processes a given turn.
if (process.env.CHANNEL_TURN_SCHEDULER_ENABLED !== 'false') {
  require('./services/channelOrchestrator').startTurnScheduler();
}

// Durable job-queue workers: inbound channel webhooks, flows, events, outbound sends,
// connector triggers, template webhooks, media cleanup (see services/workers.js).
require('./services/workers').startAll();


// ─── GDPR Retention Cron ─────────────────────────────────────────────────────
// Runs daily at 02:00 UTC to delete conversations/executions that have exceeded
// the per-agent retention_days policy.
// Schedule is configurable via GDPR_RETENTION_CRON env var (cron syntax).
const gdprService = require('./services/gdprService');
// Default fallback: daily at 02:00 UTC ('0 2 * * *')
const GDPR_RETENTION_CRON = process.env.GDPR_RETENTION_CRON || '0 2 * * *';

(function startGdprRetentionCron() {
  try {
    const cron = require('node-cron');
    if (!cron.validate(GDPR_RETENTION_CRON)) {
      console.warn(`[GDPR] Invalid cron expression "${GDPR_RETENTION_CRON}" — retention cron not started.`);
      return;
    }
    cron.schedule(GDPR_RETENTION_CRON, async () => {
      try {
        await gdprService.runRetention();
      } catch (err) {
        console.error('[GDPR] Retention cron error:', err.message);
      }
    }, { timezone: 'UTC' });
    console.log(`[GDPR] Retention cron scheduled: ${GDPR_RETENTION_CRON} (UTC)`);
  } catch (err) {
    // node-cron not installed — skip silently (cron can also be run externally)
    console.warn('[GDPR] node-cron not available; skipping retention cron setup:', err.message);
  }
})();
// ─────────────────────────────────────────────────────────────────────────────

// ─── Handoff Fallback Poller ──────────────────────────────────────────────────
// Checks every HANDOFF_FALLBACK_INTERVAL_SECONDS (default: 30) for conversations
// that are in handoff_requested state and have exceeded their configured
// fallback_timeout_seconds without a human joining.  Safe to run across
// multiple instances — uses a per-conversation MongoDB lock to prevent
// duplicate messages.
(function startHandoffFallbackPoller() {
  const handoffFallbackService = require('./services/handoffFallbackService');
  const intervalSeconds = parseInt(process.env.HANDOFF_FALLBACK_INTERVAL_SECONDS, 10) || 30;
  const intervalMs = intervalSeconds * 1000;

  const run = async () => {
    try {
      await handoffFallbackService.processHandoffFallbacks();
    } catch (err) {
      console.error('[HandoffFallback] Poller error:', err.message);
    }
  };

  // Delay first run by one interval so the DB connection is established
  setTimeout(() => {
    run();
    setInterval(run, intervalMs);
  }, intervalMs);

  console.log(`[HandoffFallback] Poller started (interval: ${intervalSeconds}s)`);
})();
// ─────────────────────────────────────────────────────────────────────────────

// Basic route for testing
app.get('/health', publicLimiter, (req, res) => {
  res.json({ status: 'ok', service: 'llm-crafter' });
});

const PORT = process.env.PORT || 3000;
const HOST = '0.0.0.0';

app.listen(PORT, HOST, () => {
  console.log(`Server running in ${process.env.NODE_ENV} mode on ${HOST}:${PORT}`);
});

module.exports = app;
