const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,256}$/;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;
const MAX_SKUS = 1000;
const MAX_BODY_BYTES = 128 * 1024;
export const DEFAULT_UPSTREAM_URL = 'https://anin-masterlocation.vercel.app/api/locations';

function normalizeCode(raw) {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  // Preserve leading zeroes and alphanumeric SKUs. Never coerce to Number.
  if (!value || value.length > 256 || CONTROL_CHAR_PATTERN.test(value)) return null;
  return value;
}

function resolveUpstreamConfig(env, { allowLocalUpstream = false } = {}) {
  const apiKey = String(env.ANIN_LOCATION_API_KEY || '').trim();
  if (!TOKEN_PATTERN.test(apiKey)) {
    throw new Error('Invalid ANIN_LOCATION_API_KEY');
  }
  const rawUrl = String(env.ANIN_LOCATION_API_URL || DEFAULT_UPSTREAM_URL).trim();
  const url = new URL(rawUrl);
  const isLocalHttp = allowLocalUpstream
    && url.protocol === 'http:'
    && (url.hostname === '127.0.0.1' || url.hostname === 'localhost');
  if ((url.protocol !== 'https:' && !isLocalHttp)
      || url.username || url.password || url.search || url.hash) {
    throw new Error('Invalid ANIN_LOCATION_API_URL');
  }
  return { url, apiKey };
}

function isSameOriginRequest(req) {
  const secFetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    return false;
  }

  const origin = String(req.headers.origin || '').trim();
  if (!origin) return true;

  const forwardedHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
  const requestHost = (forwardedHost || String(req.headers.host || '').trim()).toLowerCase();
  if (!requestHost) return false;

  try {
    const parsedOrigin = new URL(origin);
    return parsedOrigin.host.toLowerCase() === requestHost;
  } catch {
    return false;
  }
}

async function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  if (req.body !== undefined) {
    if (typeof req.body === 'string') {
      if (Buffer.byteLength(req.body, 'utf8') > maxBytes) {
        const err = new Error('Payload too large');
        err.code = 'PAYLOAD_TOO_LARGE';
        throw err;
      }
      return JSON.parse(req.body);
    }
    if (Buffer.isBuffer(req.body)) {
      if (req.body.byteLength > maxBytes) {
        const err = new Error('Payload too large');
        err.code = 'PAYLOAD_TOO_LARGE';
        throw err;
      }
      return JSON.parse(req.body.toString('utf8'));
    }
    return req.body;
  }

  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    total += buf.byteLength;
    if (total > maxBytes) {
      const err = new Error('Payload too large');
      err.code = 'PAYLOAD_TOO_LARGE';
      throw err;
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) {
    const err = new Error('Empty body');
    err.code = 'INVALID_BODY';
    throw err;
  }
  return JSON.parse(raw);
}

function validUpstreamEntry(entry) {
  if (entry === null) return true;
  if (!entry || Array.isArray(entry) || typeof entry !== 'object') return false;
  if (entry.location !== null && typeof entry.location !== 'string') return false;
  if (entry.zone !== undefined && entry.zone !== null && typeof entry.zone !== 'string') return false;
  if (entry.shelf !== undefined && entry.shelf !== null && !Number.isInteger(entry.shelf)) return false;
  if (entry.level !== undefined && entry.level !== null && !Number.isInteger(entry.level)) return false;
  if (entry.updatedAt !== undefined && entry.updatedAt !== null && typeof entry.updatedAt !== 'string') return false;
  return true;
}

/**
 * Same-origin read-only proxy for WH-Branch -> AninMasterLocation bulk API.
 * Keeps ANIN_LOCATION_API_KEY strictly server-side (never bundled into Vite).
 */
export function createMasterLocationsHandler({
  env = process.env,
  fetchImpl = fetch,
  timeoutMs = 12000,
  allowLocalUpstream = false,
} = {}) {
  return async function masterLocations(req, res) {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Vercel-CDN-Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const send = (status, body) => {
      res.statusCode = status;
      res.end(JSON.stringify(body));
    };
    const error = (status, code, message) => send(status, { error: { code, message } });

    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return error(405, 'METHOD_NOT_ALLOWED', 'Only POST is supported.');
    }

    if (!isSameOriginRequest(req)) {
      return error(403, 'FORBIDDEN', 'Cross-origin requests are not allowed.');
    }

    let params;
    try {
      params = new URL(req.url, 'http://localhost').searchParams;
    } catch {
      return error(400, 'INVALID_QUERY', 'Invalid request query.');
    }
    if ([...params.keys()].length > 0) {
      return error(400, 'INVALID_QUERY', 'Send skus in the JSON body without query parameters.');
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      if (err?.code === 'PAYLOAD_TOO_LARGE') {
        return error(413, 'PAYLOAD_TOO_LARGE', 'Request body is too large.');
      }
      return error(400, 'INVALID_BODY', 'Provide a JSON object with a non-empty skus string array.');
    }

    if (!body || Array.isArray(body) || typeof body !== 'object') {
      return error(400, 'INVALID_BODY', 'Provide a JSON object with a non-empty skus string array.');
    }
    const keys = Object.keys(body);
    if (keys.length !== 1 || keys[0] !== 'skus' || !Array.isArray(body.skus)) {
      return error(400, 'INVALID_BODY', 'Provide a JSON object containing only a skus array.');
    }
    if (body.skus.length === 0 || body.skus.length > MAX_SKUS) {
      return error(400, 'INVALID_BODY', `Provide between 1 and ${MAX_SKUS} skus.`);
    }

    const uniqueSkus = [];
    const seen = new Set();
    for (const rawSku of body.skus) {
      const sku = normalizeCode(rawSku);
      if (!sku) {
        return error(400, 'INVALID_BODY', 'Each sku must be a string of 1–256 characters without control characters.');
      }
      if (!seen.has(sku)) {
        seen.add(sku);
        uniqueSkus.push(sku);
      }
    }

    let upstreamConfig;
    try {
      upstreamConfig = resolveUpstreamConfig(env, { allowLocalUpstream });
    } catch {
      return error(503, 'API_NOT_CONFIGURED', 'Master location API is not configured.');
    }

    try {
      const upstream = await fetchImpl(upstreamConfig.url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${upstreamConfig.apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ skus: uniqueSkus }),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error',
        cache: 'no-store',
      });
      if (!upstream.ok) throw new Error(`Upstream HTTP ${upstream.status}`);
      const payload = await upstream.json();
      const rawLocations = payload?.data?.locations;
      if (!rawLocations || Array.isArray(rawLocations) || typeof rawLocations !== 'object') {
        throw new Error('Invalid upstream response');
      }

      const locations = Object.create(null);
      for (const sku of uniqueSkus) {
        const entry = Object.hasOwn(rawLocations, sku) ? rawLocations[sku] : null;
        if (!validUpstreamEntry(entry)) throw new Error('Invalid upstream entry');
        locations[sku] = entry === null
          ? null
          : {
              sku,
              location: entry.location,
              zone: entry.zone ?? null,
              shelf: entry.shelf ?? null,
              level: entry.level ?? null,
              updatedAt: entry.updatedAt ?? null,
            };
      }
      return send(200, { data: { locations } });
    } catch {
      return error(503, 'UPSTREAM_UNAVAILABLE', 'AninMasterLocation service is temporarily unavailable.');
    }
  };
}
