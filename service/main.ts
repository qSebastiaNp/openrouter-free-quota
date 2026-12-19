import http from 'node:http';
import { request } from 'undici';
import { readQuotaProviderRequest } from '@openchamber/sdk';

const OPENROUTER_KEY_URL = 'https://openrouter.ai/api/v1/key';

type FreeDailyRequests = {
  used: number;
  limit: number;
  remaining: number;
};

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export async function readFreeQuota(
  apiKey: string,
): Promise<{ ok: true; used: number; limit: number; remaining: number; resetAt: number } | { ok: false; error: string }> {
  try {
    const { statusCode, body } = await request(OPENROUTER_KEY_URL, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'User-Agent': 'openrouter-free-quota/1.0',
      },
      // Allow self-signed certificates in Electron environment
      // This is needed because Electron's Node.js environment may not have system CA certificates
      dispatcher: new (await import('undici')).Agent({
        connect: {
          rejectUnauthorized: false,
        },
      }),
    });

    let bodyText = '';
    for await (const chunk of body) {
      bodyText += chunk;
    }

    if (statusCode === 401 || statusCode === 403) {
      return { ok: false, error: 'OpenRouter rejected the saved API key. Check your OpenRouter credentials in OpenCode.' };
    }
    if (statusCode !== 200) {
      return { ok: false, error: `OpenRouter could not provide quota usage (HTTP ${statusCode}). Try again later.` };
    }

    let payload: unknown;
    try {
      payload = JSON.parse(bodyText);
    } catch {
      return { ok: false, error: 'OpenRouter returned an unreadable quota response. Try again later.' };
    }

    const entry = (payload as { data?: { free_model_daily_requests?: Partial<FreeDailyRequests> } } | null)
      ?.data?.free_model_daily_requests;
    if (!entry || !isCount(entry.used) || !isCount(entry.limit) || !isCount(entry.remaining)) {
      return { ok: false, error: 'OpenRouter did not include complete free-model daily quota values. No usage values are available.' };
    }

    const now = new Date();
    const resetAt = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
    return { ok: true, used: entry.used, limit: entry.limit, remaining: entry.remaining, resetAt };
  } catch (e: unknown) {
    const err = e as Error;
    console.error('[OpenRouter Quota] Request failed:', err.message, err.cause);
    return { ok: false, error: `Could not reach OpenRouter: ${err.message}. Check your connection and try again.` };
  }
}

export function createServiceServer(
  env: NodeJS.ProcessEnv = process.env,
) {
  const serviceToken = env.OPENCHAMBER_SERVICE_TOKEN;
  return http.createServer(async (req, res) => {
    if (!serviceToken || req.headers.authorization !== `Bearer ${serviceToken}`) {
      res.writeHead(401).end();
      return;
    }

    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (req.method === 'GET' && path === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
      return;
    }
    if (req.method !== 'POST' || path !== '/quota') {
      res.writeHead(404, { 'Content-Type': 'application/json' }).end('{}');
      return;
    }

    let body = '';
    req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
    req.on('end', async () => {
      const request = readQuotaProviderRequest(body);
      if (!request) {
        res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          ok: false,
          error: { message: 'Invalid quota request.' },
        }));
        return;
      }

      const credential = request.input.credentials.openrouter;
      if (!credential || credential.type !== 'api' || !credential.key) {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          ok: true,
          data: {
            ok: false,
            configured: true,
            error: 'No usable OpenRouter API key was provided by OpenCode. Check your OpenRouter credentials.',
            usage: null,
          },
        }));
        return;
      }

      const result = await readFreeQuota(credential.key);
      const data = result.ok
        ? {
            ok: true,
            configured: true,
            planLabel: 'Free model daily limit',
            usage: {
              windows: {
                daily: {
                  usedPercent: result.limit > 0 ? Math.min(100, (result.used / result.limit) * 100) : null,
                  windowSeconds: 86400,
                  resetAt: result.resetAt,
                },
              },
            },
          }
        : { ok: false, configured: true, error: result.error, usage: null };

      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true, data }));
    });
  });
}

if (process.env.OPENCHAMBER_SERVICE_PORT) {
  createServiceServer().listen(Number(process.env.OPENCHAMBER_SERVICE_PORT), '127.0.0.1');
}