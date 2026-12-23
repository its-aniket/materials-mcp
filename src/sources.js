import { z } from 'zod';

export const MATERIALS_URL = 'https://api.physicallybased.info/v2/materials';
export const CC0 = 'CC0 1.0 Universal';
export const TEXTURE_ID = /^[A-Za-z0-9_-]{2,64}$/;

const TEXTURES_URL = 'https://ambientcg.com/api/v3/assets';
const TEXTURE_FIELDS = 'type,title,url,downloads,tags,maps,thumbnails,shortDescription,dimensions,technique';
const HOUR = 60 * 60 * 1000;

const numbers = z.array(z.number());
const rgb = numbers.length(3);
const range = numbers.min(1).max(3);
const strings = z.array(z.string());
const color = z.object({ colorSpace: z.string(), color: rgb });
const colors = z.array(color);
const optional = (schema) => z.preprocess((value) => value ?? undefined, schema.optional());
const materialRecord = z.looseObject({
  name: z.string().min(1),
  color: optional(colors),
  metalness: optional(z.number()),
  roughness: optional(z.number()),
  diffuseRoughness: optional(z.number()),
  ior: optional(z.number()),
  coatIor: optional(z.number()),
  transmission: optional(z.number()),
  transmissionDepth: optional(z.number().nonnegative()),
  transmissionDispersion: optional(z.number().positive().refine((abbe) => Number.isFinite(20 / abbe))),
  subsurfaceRadius: optional(rgb),
  thinFilmThickness: optional(range),
  thinFilmIor: optional(z.number()),
  density: optional(range),
  viscosity: optional(range),
  surfaceTension: optional(z.number()),
  acousticAbsorption: optional(numbers.length(6)),
  specularColor: optional(z.array(z.object({ format: strings, color: colors }))),
  complexIor: optional(z.array(z.object({ colorSpace: z.string(), n: rgb, k: rgb }))),
  volumeCoefficients: optional(z.object({
    absorption: optional(colors),
    scattering: optional(colors),
    anisotropy: optional(colors),
  })),
  category: optional(strings),
  group: optional(z.string()),
  description: optional(z.string()),
  tags: optional(strings),
  references: optional(z.array(z.looseObject({}))),
});

const materialsResponse = {
  envelope: z.object({
    header: z.object({ license: optional(z.string()) }),
    data: z.array(z.unknown()),
  }),
  recordsKey: 'data',
  record: materialRecord,
};

const httpUrl = z.url({ protocol: /^https?$/ });
const download = z.object({
  attributes: z.string(),
  extension: z.string(),
  size: z.number().int().nonnegative(),
  url: httpUrl,
});
const textureRecord = z.object({
  id: z.string().regex(TEXTURE_ID),
  type: z.literal('material'),
  title: z.string(),
  url: httpUrl,
  downloads: z.array(download),
  maps: strings,
  tags: optional(strings),
  thumbnails: optional(z.record(z.string(), httpUrl)),
  shortDescription: optional(z.string()),
  dimensions: optional(z.object({ width: z.number(), height: z.number(), depth: z.number() })),
  technique: optional(z.string()),
});
const texturesResponse = {
  envelope: z.object({
    totalResults: optional(z.number().int().nonnegative()),
    assets: z.array(z.unknown()),
  }),
  recordsKey: 'assets',
  record: textureRecord,
};

function validateResponse(body, source, { envelope, recordsKey, record }) {
  const result = envelope.safeParse(body);
  if (!result.success) {
    const field = result.error.issues[0].path.join('.') || 'response';
    throw new Error(`${source} returned an unexpected response shape (${field}).`);
  }

  const response = result.data;
  const records = [];
  let firstInvalidField;
  for (const [index, value] of response[recordsKey].entries()) {
    const checked = record.safeParse(value);
    if (checked.success) {
      records.push(checked.data);
    } else {
      const field = [recordsKey, index, ...checked.error.issues[0].path].join('.');
      console.error(`${source} skipped an invalid record (${field}).`);
      firstInvalidField ??= field;
    }
  }
  if (firstInvalidField && records.length === 0) {
    throw new Error(`${source} returned an unexpected response shape (${firstInvalidField}). No valid records.`);
  }
  return { ...response, [recordsKey]: records };
}

function createJsonClient({ fetchImpl, now, cacheSize, timeoutMs }) {
  const cache = new Map();
  const inFlight = new Map();

  async function load(url, source, schema) {
    const signal = AbortSignal.timeout(timeoutMs);
    let response;
    try {
      response = await fetchImpl(url, {
        headers: { 'User-Agent': 'materials-mcp/0.1.0', Accept: 'application/json' },
        redirect: 'error',
        signal,
      });
    } catch {
      if (signal.aborted) throw new Error(`${source} request timed out.`);
      throw new Error(`Could not reach ${source}.`);
    }

    if (!response.ok) throw new Error(`${source} returned HTTP ${response.status}.`);
    let body;
    try {
      body = await response.json();
    } catch {
      if (signal.aborted) throw new Error(`${source} request timed out.`);
      throw new Error(`${source} returned invalid JSON.`);
    }

    return validateResponse(body, source, schema);
  }

  return async function request(url, source, schema, ttl) {
    const cached = cache.get(url);
    if (cached) {
      cache.delete(url);
      if (now() < cached.expiresAt) {
        cache.set(url, cached);
        return cached.data;
      }
    }

    if (inFlight.has(url)) return inFlight.get(url);
    const pending = load(url, source, schema)
      .then((data) => {
        cache.set(url, { data, expiresAt: now() + ttl });
        if (cache.size > cacheSize) cache.delete(cache.keys().next().value);
        return data;
      })
      .finally(() => inFlight.delete(url));
    inFlight.set(url, pending);
    return pending;
  };
}

export function createSources({
  fetchImpl = globalThis.fetch,
  now = Date.now,
  cacheSize = 128,
  timeoutMs = 30_000,
} = {}) {
  const request = createJsonClient({ fetchImpl, now, cacheSize, timeoutMs });
  return {
    materials() {
      return request(MATERIALS_URL, 'physicallybased.info', materialsResponse, 24 * HOUR);
    },
    textures(parameters) {
      const url = new URL(TEXTURES_URL);
      url.search = new URLSearchParams({
        type: 'material',
        include: TEXTURE_FIELDS,
        ...parameters,
      }).toString();
      return request(url.href, 'ambientCG', texturesResponse, HOUR);
    },
  };
}
