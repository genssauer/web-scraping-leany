import { CookieJar } from 'tough-cookie';
import { isAuthenticatedHtml, parseLoginPage, parseQuotePage } from './parser.js';

const TRANSIENT_CODES = new Set([
  'ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED',
  'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT',
]);

export class ScraperError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ScraperError';
    this.code = code;
  }
}

class HttpStatusError extends Error {
  constructor(status) {
    super(`HTTP ${status}`);
    this.status = status;
  }
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class AuthenticatedScraper {
  constructor({
    baseUrl,
    username,
    password,
    timeoutMs = 10000,
    retries = 3,
    delayMs = 250,
    logger = { warn() {}, info() {} },
  }) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.username = username;
    this.password = password;
    this.timeoutMs = timeoutMs;
    this.retries = retries;
    this.delayMs = delayMs;
    this.logger = logger;
  }

  async requestWithRetry(request, { runId, onRetry } = {}) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await request();
      } catch (error) {
        const retryable = error.status === 429
          || (error.status >= 500 && error.status < 600)
          || error.name === 'TimeoutError'
          || TRANSIENT_CODES.has(error.code)
          || TRANSIENT_CODES.has(error.cause?.code);
        if (!retryable || attempt >= this.retries) throw error;
        const event = {
          code: 'EXTERNAL_REQUEST_RETRIED',
          message: 'An external request failed and will be retried.',
          at: new Date().toISOString(),
          attempt: attempt + 1,
          status: error.status,
        };
        onRetry?.(event);
        this.logger.warn?.({ runId, ...event }, 'Retrying external request');
        await wait(Math.min(250 * (2 ** attempt), 4000));
      }
    }
  }

  createHttpSession(jar) {
    const timeoutMs = this.timeoutMs;
    const baseUrl = this.baseUrl;
    const allowedOrigin = new URL(baseUrl).origin;
    return {
      async request(path, options = {}) {
        let url = new URL(path, `${baseUrl}/`);
        let method = options.method || 'GET';
        let body = options.body;
        const headers = {
          'User-Agent': 'WebScrapingChallenge/1.0 (+educational project)',
          ...options.headers,
        };

        for (let redirects = 0; redirects <= 10; redirects += 1) {
          const cookie = await jar.getCookieString(url.toString());
          if (cookie) headers.Cookie = cookie;
          else delete headers.Cookie;
          const response = await fetch(url, {
            method,
            body,
            headers,
            redirect: 'manual',
            signal: AbortSignal.timeout(timeoutMs),
          });
          const setCookies = response.headers.getSetCookie?.()
            || [response.headers.get('set-cookie')].filter(Boolean);
          for (const setCookie of setCookies) {
            await jar.setCookie(setCookie, url.toString());
          }

          if ([301, 302, 303, 307, 308].includes(response.status)) {
            const location = response.headers.get('location');
            await response.body?.cancel();
            if (!location || redirects === 10) throw new Error('Invalid or excessive HTTP redirect');
            const redirectedUrl = new URL(location, url);
            if (redirectedUrl.origin !== allowedOrigin) {
              throw new Error('Refusing to follow a redirect outside the scraping platform');
            }
            redirectedUrl.hash = '';
            url = redirectedUrl;
            if (response.status === 303 || ([301, 302].includes(response.status) && method === 'POST')) {
              method = 'GET';
              body = undefined;
              delete headers['Content-Type'];
            }
            continue;
          }

          if (!response.ok) {
            await response.body?.cancel();
            throw new HttpStatusError(response.status);
          }
          return { html: await response.text(), url: url.href };
        }
        throw new Error('HTTP redirect limit exceeded');
      },
    };
  }

  async scrape(onPage = async () => {}, retryContext = {}) {
    if (!this.username || !this.password) {
      throw new ScraperError('CREDENTIALS_MISSING', 'Scraper credentials are not configured.');
    }

    const jar = new CookieJar();
    const client = this.createHttpSession(jar);
    const request = (path, options) => this.requestWithRetry(() => client.request(path, options), retryContext);

    let loginPage;
    try {
      ({ html: loginPage } = await request('/login'));
    } catch {
      this.logger.warn?.({ code: 'LOGIN_PAGE_UNAVAILABLE' }, 'Scraper could not load the login page');
      throw new ScraperError('LOGIN_PAGE_UNAVAILABLE', 'Could not load the login page.');
    }

    let csrf;
    try {
      csrf = parseLoginPage(loginPage);
    } catch {
      throw new ScraperError('CSRF_TOKEN_MISSING', 'The login page did not contain the expected CSRF token.');
    }

    const form = new URLSearchParams({
      username: this.username,
      password: this.password,
      [csrf.csrfName]: csrf.csrfToken,
    });
    try {
      await request('/login', {
        method: 'POST',
        body: form,
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': 'WebScrapingChallenge/1.0 (+educational project)',
        },
      });
    } catch {
      this.logger.warn?.({ code: 'AUTHENTICATION_FAILED' }, 'Scraper login request failed');
      throw new ScraperError('AUTHENTICATION_FAILED', 'The platform rejected the login request.');
    }

    let home;
    try {
      home = await request('/');
    } catch {
      this.logger.warn?.({ code: 'SESSION_VALIDATION_FAILED' }, 'Scraper could not validate the session');
      throw new ScraperError('SESSION_VALIDATION_FAILED', 'Could not validate the authenticated session.');
    }
    if (!isAuthenticatedHtml(home.html)) {
      this.logger.warn?.({ code: 'AUTHENTICATION_FAILED' }, 'The platform did not confirm an authenticated session');
      throw new ScraperError('AUTHENTICATION_FAILED', 'The platform did not confirm an authenticated session.');
    }
    this.logger.info?.({ status: 'success' }, 'Scraper authentication validated');

    const visited = new Set();
    const assertUnvisited = (url) => {
      if (visited.has(url)) {
        throw new ScraperError('PAGINATION_LOOP', 'The next page points to a page that has already been processed.');
      }
    };
    const allowedOrigin = new URL(this.baseUrl).origin;
    let pageUrl = home.url;
    let page = home;
    let pagesProcessed = 0;
    let recordsFound = 0;
    let recordsUpserted = 0;

    while (pageUrl) {
      assertUnvisited(pageUrl);
      const current = new URL(pageUrl);
      if (current.origin !== allowedOrigin) {
        throw new ScraperError('INVALID_PAGINATION_LINK', 'The pagination link points outside the scraping platform.');
      }

      if (!page) {
        if (this.delayMs) await wait(this.delayMs);
        try {
          page = await request(pageUrl);
        } catch {
          this.logger.warn?.({ code: 'PAGE_UNAVAILABLE', path: current.pathname }, 'Scraper could not load a page');
          throw new ScraperError('PAGE_UNAVAILABLE', `Could not load page ${current.pathname}.`);
        }
      }
      if (!isAuthenticatedHtml(page.html)) {
        throw new ScraperError('SESSION_EXPIRED', 'The platform stopped confirming the authenticated session.');
      }
      assertUnvisited(page.url);
      visited.add(page.url);

      let parsed;
      try {
        parsed = parseQuotePage(page.html, page.url);
      } catch {
        throw new ScraperError('HTML_STRUCTURE_CHANGED', `Could not extract quotes from ${current.pathname}.`);
      }

      const pageProgress = {
        pageUrl: page.url,
        quotes: parsed.quotes,
        pagesProcessed: pagesProcessed + 1,
        recordsFound: recordsFound + parsed.quotes.length,
        recordsUpserted,
      };
      const persisted = await onPage(pageProgress);
      pagesProcessed += 1;
      recordsFound += parsed.quotes.length;
      recordsUpserted += Number(persisted || 0);
      pageUrl = parsed.nextUrl;
      page = null;
    }

    return { pagesProcessed, recordsFound, recordsUpserted };
  }
}
