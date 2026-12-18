'use strict';

const http = require('node:http');
const path = require('node:path');
const { createStore } = require('./store');
const { ToolError } = require('./auth');
const { TOOL_DEFINITIONS, createToolHandlers, invokeTool } = require('./tools');

const ROOT_DIR = path.resolve(__dirname, '..');
const DEFAULT_DATA_DIR = path.join(ROOT_DIR, 'data');
const DEFAULT_ACTIONS_LOG = path.join(ROOT_DIR, 'actions_log.jsonl');

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    const MAX_BODY_BYTES = 1024 * 1024; // 1 MB limit

    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        reject(new ToolError('invalid_request', 'Request body too large.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new ToolError('invalid_request', 'Request body is not valid JSON.'));
      }
    });

    req.on('error', () => {
      reject(new ToolError('invalid_request', 'Failed to read request body.'));
    });
  });
}

function createApp(options = {}) {
  const dataDir = options.dataDir || DEFAULT_DATA_DIR;
  const actionsLogPath = options.actionsLogPath || DEFAULT_ACTIONS_LOG;

  const storeCtx = createStore({ dataDir, actionsLogPath });
  const handlers = createToolHandlers(storeCtx);

  const handleRequest = async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;

    try {
      if (req.method === 'GET' && pathname === '/health') {
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === 'GET' && pathname === '/tools') {
        sendJson(res, 200, { tools: TOOL_DEFINITIONS });
        return;
      }

      if (req.method === 'POST' && pathname === '/reset') {
        storeCtx.reset();
        sendJson(res, 200, { ok: true, data: { reset: true } });
        return;
      }

      if (req.method === 'POST' && pathname.startsWith('/tools/')) {
        const toolName = decodeURIComponent(pathname.slice('/tools/'.length));
        if (!toolName || toolName.includes('/')) {
          sendJson(res, 404, {
            ok: false,
            error: { code: 'not_found', message: 'Tool endpoint not found.' },
          });
          return;
        }

        const body = await readJsonBody(req);
        try {
          const data = invokeTool(storeCtx, handlers, toolName, body);
          sendJson(res, 200, { ok: true, data });
        } catch (err) {
          if (err instanceof ToolError) {
            const status =
              err.code === 'not_found' && err.message.startsWith('Unknown tool')
                ? 404
                : 200;
            sendJson(res, status, {
              ok: false,
              error: { code: err.code, message: err.message },
            });
            return;
          }
          throw err;
        }
        return;
      }

      sendJson(res, 404, {
        ok: false,
        error: { code: 'not_found', message: `Route ${req.method} ${pathname} not found.` },
      });
    } catch (err) {
      if (err instanceof ToolError) {
        sendJson(res, 400, {
          ok: false,
          error: { code: err.code, message: err.message },
        });
        return;
      }
      sendJson(res, 500, {
        ok: false,
        error: { code: 'invalid_request', message: 'Internal server error.' },
      });
    }
  };

  const server = http.createServer(handleRequest);

  return { server, handleRequest, storeCtx };
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 8000;
  const host = process.env.HOST || '0.0.0.0';
  const { server } = createApp();
  server.listen(port, host, () => {
    console.log(`Alcovia tool service listening on http://${host}:${port}`);
  });
}

module.exports = { createApp };
