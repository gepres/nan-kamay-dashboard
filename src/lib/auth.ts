import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Piezas de seguridad del acceso al panel (KA-28, opción A). Puras y sin
 * estado global, para poder razonarlas y probarlas aparte del middleware.
 */

/** ¿La petición viene de esta misma máquina? */
export function isLoopback(ip: string | undefined | null): boolean {
  if (!ip) return false;
  const a = ip.replace(/^::ffff:/, '');
  return a === '127.0.0.1' || a === '::1' || a.startsWith('127.');
}

/**
 * Compara la cabecera Authorization con la esperada en tiempo constante.
 * Se comparan digests SHA-256 (misma longitud siempre): `timingSafeEqual`
 * exige buffers iguales y así no se filtra ni la longitud.
 */
export function checkBasicAuth(header: string | null, user: string, pass: string): boolean {
  if (!header) return false;
  const expected = 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64');
  const a = createHash('sha256').update(header).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

/**
 * Freno a la fuerza bruta: tras `maxFailures` fallos en `windowMs`, la IP queda
 * bloqueada `lockMs`. En memoria: basta para un panel de un solo proceso.
 */
export class LoginThrottle {
  private readonly failures = new Map<string, { count: number; first: number; lockedUntil: number }>();

  constructor(
    private readonly maxFailures = 5,
    private readonly windowMs = 15 * 60_000,
    private readonly lockMs = 15 * 60_000,
  ) {}

  /** Milisegundos de bloqueo que le quedan a la IP (0 = libre). */
  lockedFor(ip: string, now = Date.now()): number {
    const f = this.failures.get(ip);
    return f && f.lockedUntil > now ? f.lockedUntil - now : 0;
  }

  fail(ip: string, now = Date.now()): void {
    const f = this.failures.get(ip);
    if (!f || now - f.first > this.windowMs) {
      this.failures.set(ip, { count: 1, first: now, lockedUntil: 0 });
      return;
    }
    f.count += 1;
    if (f.count >= this.maxFailures) f.lockedUntil = now + this.lockMs;
  }

  succeed(ip: string): void {
    this.failures.delete(ip);
  }
}

/**
 * Anti-CSRF para métodos que cambian algo: el navegador reenvía Basic Auth
 * solo, así que un formulario de otro sitio podría disparar una acción. Se
 * exige que Origin sea este mismo host (y Sec-Fetch-Site, si viene, same-origin).
 */
export function isSameOriginRequest(req: Request): boolean {
  const site = req.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin') return false;
  const origin = req.headers.get('origin');
  if (!origin) return false;
  const host = req.headers.get('x-forwarded-host') ?? new URL(req.url).host;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}
