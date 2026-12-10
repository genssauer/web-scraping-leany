import 'dotenv/config';

function integerFromEnv(env, name, fallback, { minimum = 1, maximum = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;

  const value = Number(raw);
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

function urlFromEnv(env, name, fallback) {
  const value = env[name] || fallback;
  try {
    const parsed = new URL(value);
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Unsupported protocol');
    return parsed.toString().replace(/\/$/, '');
  } catch {
    throw new Error(`${name} must be a valid HTTP(S) URL`);
  }
}

export function loadConfig(env = process.env) {
  return {
    host: env.HOST || '0.0.0.0',
    port: integerFromEnv(env, 'PORT', 3000, { minimum: 1, maximum: 65535 }),
    dbPath: env.DB_PATH || './data/scraper.sqlite',
    scraper: {
      baseUrl: urlFromEnv(env, 'SCRAPER_BASE_URL', 'https://quotes.toscrape.com'),
      username: env.SCRAPER_USERNAME || '',
      password: env.SCRAPER_PASSWORD || '',
      timeoutMs: integerFromEnv(env, 'SCRAPER_TIMEOUT_MS', 10000, { minimum: 100, maximum: 120000 }),
      retries: integerFromEnv(env, 'SCRAPER_RETRIES', 3, { minimum: 0, maximum: 10 }),
      delayMs: integerFromEnv(env, 'SCRAPER_DELAY_MS', 250, { minimum: 0, maximum: 60000 }),
    },
  };
}
