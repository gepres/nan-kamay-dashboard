import { getSql, hasDb } from './db';

/**
 * Administración del Storage desde el panel (KA-44). Todo pasa por funciones
 * `nk_admin_*` SECURITY DEFINER de `supabase/schema.sql` (repo de la app): el
 * rol del panel no tiene permisos de escritura sobre tablas, solo EXECUTE de
 * estas capacidades acotadas y validadas en el servidor.
 */
export type MediaMode = 'compressed' | 'original';

export interface StorageKind { kind: string; files: number; bytes: number }
export interface StorageBucket { bucket: string; files: number; bytes: number; kinds: StorageKind[] }

export interface StorageAdmin {
  available: boolean;
  error: string | null;
  buckets: StorageBucket[];
  totalBytes: number;
  quotaBytes: number;
  mediaMode: MediaMode | null;
  modeUpdatedAt: string | null;
  sizeLimit: number | null;
}

export const MEDIA_BUCKET = 'nk-waypoint-media';
/** Topes ofrecidos en el panel (MB). 50 MB es el máximo por archivo del plan Free. */
export const SIZE_LIMIT_OPTIONS_MB = [10, 15, 25, 50] as const;
const MB = 1024 * 1024;

const env = (k: string): string | undefined =>
  (typeof process !== 'undefined' ? process.env[k] : undefined) ?? (import.meta.env[k] as string | undefined);

/** Cuota de la ORGANIZACIÓN en Supabase (plan Free: 1 GB). Configurable con STORAGE_QUOTA_MB. */
function quotaBytes(): number {
  const mb = Number(env('STORAGE_QUOTA_MB'));
  return (Number.isFinite(mb) && mb > 0 ? mb : 1024) * MB;
}

/** Traduce los errores de Postgres a algo accionable. */
function explain(e: unknown): string {
  const code = (e as { code?: string })?.code;
  if (code === '42883') return 'Faltan las funciones nk_admin_* en la base: aplica supabase/schema.sql del repo de la app (sección KA-44).';
  if (code === '42501') return 'El rol del panel no tiene permiso: aplica supabase/schema.sql (concede EXECUTE a metabase_ro).';
  if (code === '22023') return (e as Error).message;
  return e instanceof Error ? e.message : String(e);
}

export async function getStorageAdmin(): Promise<StorageAdmin> {
  const base: StorageAdmin = {
    available: false, error: null, buckets: [], totalBytes: 0, quotaBytes: quotaBytes(),
    mediaMode: null, modeUpdatedAt: null, sizeLimit: null,
  };
  if (!hasDb()) return { ...base, error: 'Falta DATABASE_URL en .env.' };
  const sql = getSql();
  if (!sql) return { ...base, error: 'No se pudo inicializar la conexión.' };

  try {
    const [usage, settings] = await Promise.all([
      sql<{ bucket: string; kind: string; files: string; bytes: string }[]>`SELECT * FROM public.nk_admin_storage_usage()`,
      sql<{ media_mode: string | null; mode_updated_at: Date | null; media_size_limit: string | null }[]>`SELECT * FROM public.nk_admin_media_settings()`,
    ]);

    const byBucket = new Map<string, StorageBucket>();
    for (const r of usage) {
      const b = byBucket.get(r.bucket) ?? { bucket: r.bucket, files: 0, bytes: 0, kinds: [] };
      const files = Number(r.files);
      const bytes = Number(r.bytes);
      b.files += files;
      b.bytes += bytes;
      b.kinds.push({ kind: r.kind, files, bytes });
      byBucket.set(r.bucket, b);
    }
    const buckets = [...byBucket.values()]
      .map((b) => ({ ...b, kinds: b.kinds.sort((x, y) => y.bytes - x.bytes) }))
      .sort((x, y) => y.bytes - x.bytes);

    const s = settings[0];
    const mode = s?.media_mode;
    return {
      ...base,
      available: true,
      buckets,
      totalBytes: buckets.reduce((acc, b) => acc + b.bytes, 0),
      mediaMode: mode === 'compressed' || mode === 'original' ? mode : null,
      modeUpdatedAt: s?.mode_updated_at ? s.mode_updated_at.toISOString() : null,
      sizeLimit: s?.media_size_limit != null ? Number(s.media_size_limit) : null,
    };
  } catch (e) {
    return { ...base, error: explain(e) };
  }
}

export type ActionResult = { ok: true } | { ok: false; error: string };

export async function setMediaMode(mode: string): Promise<ActionResult> {
  if (mode !== 'compressed' && mode !== 'original') return { ok: false, error: 'Modo inválido.' };
  const sql = getSql();
  if (!sql) return { ok: false, error: 'Sin conexión a la base.' };
  try {
    await sql`SELECT public.nk_admin_set_media_mode(${mode})`;
    return { ok: true };
  } catch (e) {
    return { ok: false, error: explain(e) };
  }
}

/** `limitMb` vacío = sin tope. Solo acepta los valores ofrecidos en el panel. */
export async function setMediaSizeLimit(limitMb: string): Promise<ActionResult> {
  let bytes: number | null = null;
  if (limitMb !== '') {
    const n = Number(limitMb);
    if (!SIZE_LIMIT_OPTIONS_MB.includes(n as (typeof SIZE_LIMIT_OPTIONS_MB)[number])) {
      return { ok: false, error: 'Tope inválido.' };
    }
    bytes = n * MB;
  }
  const sql = getSql();
  if (!sql) return { ok: false, error: 'Sin conexión a la base.' };
  try {
    await sql`SELECT public.nk_admin_set_media_size_limit(${bytes})`;
    return { ok: true };
  } catch (e) {
    return { ok: false, error: explain(e) };
  }
}

export function formatBytes(n: number): string {
  if (n >= 1024 * MB) return `${(n / (1024 * MB)).toFixed(2)} GB`;
  if (n >= MB) return `${(n / MB).toFixed(1)} MB`;
  return `${Math.round(n / 1024)} KB`;
}

/** Nivel del aviso de uso: 80 % avisa, 100 % es crítico. */
export function usageLevel(used: number, quota: number): 'ok' | 'warn' | 'over' {
  const r = used / quota;
  return r >= 1 ? 'over' : r >= 0.8 ? 'warn' : 'ok';
}
