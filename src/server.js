require('dotenv').config();
const express = require('express');
const rateLimit = require('express-rate-limit');
const { initDatabase } = require('./utils/db');
const { flushAllAuthStates } = require('./mysqlAuthState');
const sessionManager = require('./sessionManager');
const logger = require('./utils/logger');
const { authMiddleware } = require('./routes/authMiddleware');

const sessionRoutes = require('./routes/sessions');
const messageRoutes = require('./routes/messages');
const numberRoutes = require('./routes/numbers');

const app = express();

// Trust reverse proxy (e.g. Nginx, Cloudflare, Heroku/Render)
app.set('trust proxy', 1);

// Disable CORS by default (server-to-server only)
// Explicitly disallow arbitrary browser cross-origin requests
app.use((req, res, next) => {
  res.removeHeader('Access-Control-Allow-Origin');
  next();
});

// JSON body parser with strict size limit (max 25MB for metadata, media is sent via URL)
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: true, limit: '25mb' }));

// Simple rate limiter per IP (e.g. 120 requests per minute)
const limiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: 'rate_limit_exceeded' }
});
app.use(limiter);

// 1. Health check (no auth required, used by UptimeRobot keep-alive)
app.get('/health', (req, res) => {
  const mem = process.memoryUsage();
  return res.json({
    ok: true,
    name: 'WhatsApp Dynamic Multi-Session Gateway',
    version: '1.3.1',
    uptime: Math.floor(process.uptime()),
    sessions: sessionManager.getSessionCount(),
    memory_mb: Math.round(mem.rss / (1024 * 1024))
  });
});

// 2. Version & Release info (public, hit via browser anytime to verify deployed version)
app.get('/version', (req, res) => {
  const mem = process.memoryUsage();
  return res.json({
    ok: true,
    version: '1.3.1',
    updated_at: '2026-12-06 19:01:00',
    changelog: 'v1.3.1: Dynamic live WA Web version auto-fetch (fixes 405 Connection Failure during QR pairing) and lastError propagation.',
    engines: ['baileys'],
    wa_web_version: sessionManager.cachedWaVersion || null,
    uptime: Math.floor(process.uptime()),
    sessions: sessionManager.getSessionCount(),
    memory_mb: Math.round(mem.rss / (1024 * 1024))
  });
});

// 3. Database Connection Health Check (public, easily test MySQL from browser)
app.get('/db-check', async (req, res) => {
  try {
    const { getPool } = require('./utils/db');
    const pool = getPool();
    const [rows] = await pool.query('SELECT 1 + 1 AS test_result');
    return res.json({
      ok: true,
      message: 'Database connected successfully',
      result: rows[0].test_result
    });
  } catch (err) {
    const errorDetails = err.errors && Array.isArray(err.errors)
      ? err.errors.map(e => e.message || e.toString()).join(' | ')
      : (err.message || err.toString());
    return res.status(500).json({
      ok: false,
      error: errorDetails,
      config: {
        host: process.env.DB_HOST || '127.0.0.1',
        port: process.env.DB_PORT || '3306',
        user: process.env.DB_USER,
        database: process.env.DB_NAME
      }
    });
  }
});

// 4. Admin Restart Endpoint (protected by X-API-KEY, triggers clean shutdown so LiteSpeed spawns fresh)
app.post('/admin/restart', authMiddleware, async (req, res) => {
  logger.info('Restart requested via /admin/restart endpoint');
  res.json({ ok: true, message: 'Restarting gateway process...' });
  setTimeout(() => {
    gracefulShutdown('ADMIN_RESTART');
  }, 1000);
});

// 5. Protected Routes (require X-API-KEY header)
app.use('/sessions', authMiddleware, sessionRoutes);
app.use('/messages', authMiddleware, messageRoutes);
app.use('/numbers', authMiddleware, numberRoutes);

// Fallback 404 handler
app.use((req, res) => {
  res.status(404).json({ ok: false, error: 'not_found' });
});

// Global Express Error Handler
app.use((err, req, res, next) => {
  logger.error({ error: err.message, stack: err.stack }, 'Unhandled express request error');
  res.status(err.status || 500).json({ ok: false, error: err.message || 'internal_server_error' });
});

// Global unhandledRejection / uncaughtException handlers to keep process alive
process.on('uncaughtException', (err) => {
  logger.fatal({ error: err.message, stack: err.stack }, 'Uncaught Exception in process');
});

process.on('unhandledRejection', (reason, promise) => {
  logger.error({ reason: reason instanceof Error ? reason.message : reason }, 'Unhandled Rejection in process');
});

// Graceful shutdown handling
let isShuttingDown = false;
async function gracefulShutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  logger.info({ signal }, 'Graceful shutdown initiated');

  try {
    // 1. Flush all pending MySQL auth batch writes
    await flushAllAuthStates();
    // 2. Close active sockets cleanly without logging out
    await sessionManager.closeAllSockets();
    logger.info('Cleaned up sockets and flushed auth states successfully');
  } catch (err) {
    logger.error({ error: err.message }, 'Error during graceful shutdown');
  } finally {
    process.exit(0);
  }
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

// Start server
const PORT = parseInt(process.env.PORT || '3000', 10);

async function startServer() {
  try {
    // Auto-create database tables if not existing
    await initDatabase();

    // Auto-restore previously connected sessions
    await sessionManager.restoreSavedSessions();

    app.listen(PORT, () => {
      logger.info(`WhatsApp Gateway listening on port ${PORT}`);
    });
  } catch (err) {
    logger.fatal({ error: err.message }, 'Failed to bootstrap gateway service');
    // Still listen so healthcheck can report or retry DB
    app.listen(PORT, () => {
      logger.warn(`WhatsApp Gateway started in degraded mode on port ${PORT}`);
    });
  }
}

startServer();
