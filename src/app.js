'use strict';

const express = require('express');
const { SessionManager } = require('./engine/sessionManager');

/**
 * Night Watch HTTP Service (Section 5 API Contract)
 *
 * Endpoints:
 *   GET  /health  -> 200 {"status":"ok"}
 *   POST /decide  -> 200 decision JSON | 400/409/422 {"error":"<CODE>"}
 */

function createApp(customSessionManager = null) {
  const app = express();
  const sessionManager = customSessionManager || new SessionManager();

  // Parse JSON body with strict error handling for MALFORMED_JSON
  app.use(
    express.json({
      limit: '2mb',
      strict: false, // Allow non-object JSON values through so we return MALFORMED_JSON consistently
    })
  );

  // Catch invalid JSON syntax errors from express.json()
  app.use((err, _req, res, next) => {
    if (err && (err.type === 'entity.parse.failed' || err instanceof SyntaxError)) {
      return res.status(400).json({ error: 'MALFORMED_JSON' });
    }
    return next(err);
  });

  // GET /health
  app.get('/health', (_req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  // POST /decide
  app.post('/decide', async (req, res, next) => {
    try {
      const result = await sessionManager.handleEvent(req.body);
      return res.status(result.status).json(result.body);
    } catch (err) {
      return next(err);
    }
  });

  // Fallback global error handler (always returns JSON)
  app.use((err, _req, res, _next) => {
    console.error('[NightWatch] Unhandled error:', err);
    return res.status(500).json({ error: 'INTERNAL_ERROR' });
  });

  app.locals.sessionManager = sessionManager;
  return app;
}

const app = createApp();

if (require.main === module) {
  const PORT = Number(process.env.PORT) || 3000;
  app.listen(PORT, () => {
    console.log(`[NightWatch] Listening on port ${PORT}`);
  });
}

module.exports = { app, createApp };
