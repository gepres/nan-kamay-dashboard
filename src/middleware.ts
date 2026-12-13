import { defineMiddleware } from 'astro:middleware';
import { checkBasicAuth, isLoopback, isSameOriginRequest, LoginThrottle } from './lib/auth';

/**
 * Acceso al panel (KA-28, opción A: endurecer Basic Auth).
 *
 * - **Fallo cerrado:** sin DASH_USER/DASH_PASS el panel SOLO responde a
 *   localhost. Antes quedaba abierto a cualquiera.
 * - Comparación en tiempo constante (`timingSafeEqual`).
 * - Freno a la fuerza bruta: 5 fallos en 15 min → IP bloqueada 15 min, y una
 *   pausa tras cada fallo.
 * - Fuera de localhost exige HTTPS (Basic Auth viaja en base64, no cifrado).
 *   DASH_ALLOW_HTTP=1 lo permite, p. ej. en una red local de confianza.
 * - Anti-CSRF en POST: el panel ya puede CAMBIAR ajustes (/almacenamiento).
 */
const env = (k: string): string | undefined =>
  (typeof process !== 'undefined' ? process.env[k] : undefined) ?? (import.meta.env[k] as string | undefined);

const user = env('DASH_USER');
const pass = env('DASH_PASS');
const allowHttp = env('DASH_ALLOW_HTTP') === '1';
const throttle = new LoginThrottle();
const FAIL_DELAY_MS = 600;

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function plain(status: number, body: string, extra: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', ...extra } });
}

export const onRequest = defineMiddleware(async (ctx, next) => {
  const req = ctx.request;
  // Tras un proxy, clientAddress es el del proxy (a menudo 127.0.0.1): si hay
  // X-Forwarded-For, la petición NO se trata como local.
  const forwarded = req.headers.has('x-forwarded-for');
  let ip = 'desconocida';
  try { ip = ctx.clientAddress; } catch { /* adaptador sin IP */ }
  const local = !forwarded && isLoopback(ip);
  const https = new URL(req.url).protocol === 'https:' || req.headers.get('x-forwarded-proto') === 'https';

  if (!user || !pass) {
    if (!local) {
      return plain(403, 'Panel sin credenciales: solo accesible desde esta máquina. Define DASH_USER y DASH_PASS para abrirlo a la red.');
    }
  } else {
    if (!local && !https && !allowHttp) {
      return plain(403, 'Fuera de localhost el panel exige HTTPS (la contraseña viajaría sin cifrar). DASH_ALLOW_HTTP=1 lo permite en una red de confianza.');
    }
    const locked = throttle.lockedFor(ip);
    if (locked > 0) {
      return plain(429, 'Demasiados intentos fallidos. Prueba más tarde.', { 'Retry-After': String(Math.ceil(locked / 1000)) });
    }
    const header = req.headers.get('authorization');
    if (!checkBasicAuth(header, user, pass)) {
      if (header) {
        throttle.fail(ip);
        await new Promise((r) => setTimeout(r, FAIL_DELAY_MS));
      }
      // El valor de una cabecera solo admite Latin-1: realm en ASCII puro.
      return plain(401, 'Autenticación requerida', { 'WWW-Authenticate': 'Basic realm="Nan Kamay Panel", charset="UTF-8"' });
    }
    throttle.succeed(ip);
  }

  if (!SAFE_METHODS.has(req.method) && !isSameOriginRequest(req)) {
    return plain(403, 'Petición rechazada: origen distinto al del panel.');
  }

  const res = await next();
  res.headers.set('X-Frame-Options', 'DENY');
  res.headers.set('X-Content-Type-Options', 'nosniff');
  res.headers.set('Referrer-Policy', 'no-referrer');
  res.headers.set('Cache-Control', 'no-store');
  if (https) res.headers.set('Strict-Transport-Security', 'max-age=31536000');
  return res;
});
