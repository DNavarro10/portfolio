/**
 * Cloudflare Worker: the site's only server code.
 *
 * It handles ONE route, POST /api/contact/ (the contact form). Every other request goes
 * straight to the static files in dist/ (wrangler.jsonc: run_worker_first: ["/api/*"]),
 * so pages are served exactly as before.
 *
 * Privacy: the destination addresses live only in the CONTACT_TO secret (set in the
 * Cloudflare dashboard), never in this repo or in the HTML. The visitor never sees them.
 *
 * Spam protection, in order:
 *   1. Same-site check (the request must come from a page on this site)
 *   2. Size limit and honeypot (a hidden field only bots fill in)
 *   3. Field validation (lengths, email format, known topic, max links)
 *   4. Cloudflare Turnstile token, verified with Cloudflare before anything is sent
 *
 * Sending: Cloudflare Email Routing's send_email binding (EMAIL). Sends to verified
 * destination addresses are free. Reply-To is the visitor, so "Reply" answers them.
 *
 * Answers: JSON when the page's script asks for it (Accept: application/json), otherwise
 * a 303 redirect back to the contact page with #form-sent or #form-error.
 */

interface OutgoingEmail {
  to: string;
  cc?: string[];
  from: { email: string; name: string };
  replyTo: { email: string; name: string };
  subject: string;
  text: string;
}

interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
  EMAIL: { send(message: OutgoingEmail): Promise<{ messageId: string }> };
  /** Turnstile secret key (Cloudflare secret). */
  TURNSTILE_SECRET: string;
  /** Recipients, comma-separated: first = main inbox, the rest get a copy (Cloudflare secret). */
  CONTACT_TO: string;
}

type ErrorCode = 'invalid' | 'links' | 'captcha' | 'server';
/** Short reason shown after a failed spam check (Cloudflare's public error codes, no personal data). */
type Verdict = { ok: boolean; reason: string };

const SENDER = { email: 'contact@diegonavarrocr.com', name: 'diegonavarrocr.com' };
const CONTACT_PAGE = { en: '/contact/', es: '/es/contacto/' } as const;
/** Topic values from the form's <select>, with an English label for the email subject. */
const TOPICS: Record<string, string> = {
  role: 'Job opportunity',
  project: 'SEO project',
  other: 'Other',
};
const MAX_BODY_BYTES = 32_000;
const MAX_LINKS = 3;
const EMAIL_PATTERN = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[a-z]{2,}$/i;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/api/contact/' || url.pathname === '/api/contact') {
      return handleContact(request, env, url);
    }
    // Anything else under /api/ doesn't exist; all other paths never reach this Worker.
    if (url.pathname.startsWith('/api/')) return reply(404, { ok: false });
    return env.ASSETS.fetch(request);
  },
};

async function handleContact(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method !== 'POST') {
    return reply(405, { ok: false }, { Allow: 'POST' });
  }
  const wantsJson = (request.headers.get('Accept') ?? '').includes('application/json');

  // 1. Same-site: browsers send an Origin header with every form POST.
  if (request.headers.get('Origin') !== url.origin) return reply(403, { ok: false });

  // 2. Size limit, then read the fields.
  if (Number(request.headers.get('Content-Length') ?? 0) > MAX_BODY_BYTES) {
    return reply(413, { ok: false });
  }
  let data: FormData;
  try {
    data = await request.formData();
  } catch {
    return reply(400, { ok: false });
  }
  const field = (name: string) => String(data.get(name) ?? '').trim();
  const lang = field('lang') === 'es' ? 'es' : 'en';
  const done = (ok: boolean, error?: ErrorCode, reason?: string) =>
    wantsJson
      ? reply(ok ? 200 : 400, ok ? { ok } : { ok, error, reason })
      : Response.redirect(`${url.origin}${CONTACT_PAGE[lang]}#form-${ok ? 'sent' : 'error'}`, 303);

  // Honeypot filled in: a bot. Pretend it worked so it doesn't try again.
  if (field('website') !== '') return done(true);

  // 3. Validation (the same limits as the HTML form).
  const name = field('name');
  const email = field('email');
  const company = field('company');
  const topic = field('topic');
  const message = field('message');
  const valid =
    name.length >= 1 &&
    name.length <= 100 &&
    email.length <= 200 &&
    EMAIL_PATTERN.test(email) &&
    company.length <= 100 &&
    topic in TOPICS &&
    message.length >= 10 &&
    message.length <= 5000;
  if (!valid) return done(false, 'invalid');
  if ((message.match(/https?:\/\/|www\./gi) ?? []).length > MAX_LINKS) return done(false, 'links');

  // 4. Turnstile: ask Cloudflare whether the token is real, fresh, and for this site.
  const human = await verifyTurnstile(
    field('cf-turnstile-response'),
    env.TURNSTILE_SECRET,
    request.headers.get('CF-Connecting-IP'),
    url.hostname,
  );
  if (!human.ok) return done(false, 'captcha', human.reason);

  // Send: main inbox in "to", any other address as a copy.
  const recipients = (env.CONTACT_TO ?? '')
    .split(',')
    .map((address) => address.trim())
    .filter(Boolean);
  if (recipients.length === 0) return done(false, 'server');
  const oneLine = (text: string) => text.replace(/[\r\n]+/g, ' ').slice(0, 80);
  try {
    await env.EMAIL.send({
      to: recipients[0],
      cc: recipients.length > 1 ? recipients.slice(1) : undefined,
      from: SENDER,
      replyTo: { email, name: oneLine(name) },
      subject: `Website message: ${TOPICS[topic]} from ${oneLine(name)}`,
      text: [
        `Name: ${name}`,
        `Email: ${email}`,
        `Company: ${company || '-'}`,
        `Topic: ${TOPICS[topic]}`,
        `Page language: ${lang.toUpperCase()}`,
        '',
        message,
        '',
        '--',
        'Sent from the contact form on diegonavarrocr.com. Reply to this email to answer.',
      ].join('\n'),
    });
  } catch (error) {
    // Visible in the Worker's logs in the Cloudflare dashboard (no personal data logged).
    console.error('Contact form: sending failed', (error as { code?: string }).code ?? error);
    return done(false, 'server');
  }
  return done(true);
}

async function verifyTurnstile(
  token: string,
  secret: string,
  ip: string | null,
  hostname: string,
): Promise<Verdict> {
  if (!token || !secret) {
    const reason = !token ? 'missing-token' : 'missing-secret';
    console.error('Turnstile:', reason);
    return { ok: false, reason };
  }
  const body = new FormData();
  body.append('secret', secret.trim()); // a stray space or line break from copy-paste breaks it
  body.append('response', token);
  if (ip) body.append('remoteip', ip);
  try {
    const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body,
    });
    const outcome = (await response.json()) as {
      success?: boolean;
      hostname?: string;
      'error-codes'?: string[];
    };
    // On the live site, the token must have been issued for this hostname.
    const local = hostname === 'localhost' || hostname === '127.0.0.1';
    const ok = outcome.success === true && (local || outcome.hostname === hostname);
    if (ok) return { ok, reason: '' };
    // Cloudflare's reason codes (e.g. invalid-input-secret), also in the Worker's logs.
    const reason =
      outcome['error-codes']?.join(',') || `hostname-mismatch:${outcome.hostname ?? 'none'}`;
    console.error('Turnstile: rejected', reason);
    return { ok: false, reason };
  } catch (error) {
    console.error('Turnstile: siteverify request failed', error);
    return { ok: false, reason: 'siteverify-unreachable' };
  }
}

function reply(status: number, body: object, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Robots-Tag': 'noindex',
      ...headers,
    },
  });
}
