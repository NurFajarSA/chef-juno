import { OFFLINE_AFTER_MS } from './constants.js';

export type MachineStatus = 'online' | 'offline' | 'busy' | 'revoked';

export interface MachineLike {
  revoked?: boolean;
  /** epoch ms */
  lastSeenAtMs?: number | null;
  currentJobIds?: string[];
  concurrency?: number;
}

/** §12.7 — status mesin dihitung, tidak disimpan. */
export function machineStatus(m: MachineLike, nowMs: number, offlineAfterMs = OFFLINE_AFTER_MS): MachineStatus {
  if (m.revoked) return 'revoked';
  if (m.lastSeenAtMs == null || nowMs - m.lastSeenAtMs > offlineAfterMs) return 'offline';
  if ((m.currentJobIds?.length ?? 0) >= (m.concurrency ?? 1)) return 'busy';
  return 'online';
}

export const MACHINE_STATUS_LABEL: Record<MachineStatus, string> = {
  online: 'Online',
  offline: 'Offline',
  busy: 'Sibuk',
  revoked: 'Dicabut',
};

/** Normalisasi kode registrasi: huruf besar, tanpa spasi, format XXXX-XXXX. */
export function normalizeRegistrationCode(code: string): string {
  const c = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return c.length === 8 ? `${c.slice(0, 4)}-${c.slice(4)}` : c;
}

export const REGISTRATION_CODE_RE = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}$/;

/** Jeda per peringkat: mesin ke-r di urutan job menunggu r × jeda ini sejak job dibuat sebelum boleh mengambilnya. */
export const CLAIM_STEP_MS = 20_000;

export interface MachineForOrder extends MachineLike {
  id: string;
  /** urutan prioritas dari dashboard: makin kecil makin utama; kosong = paling belakang */
  priority?: number | null;
  /** epoch ms, pemecah seri (yang lebih dulu terdaftar lebih utama) */
  createdAtMs?: number | null;
}

/** Urutkan mesin menurut prioritas dashboard (kecil dulu), lalu yang lebih dulu terdaftar, lalu id. */
export function byPriority<T extends MachineForOrder>(a: T, b: T): number {
  const pa = typeof a.priority === 'number' ? a.priority : Number.MAX_SAFE_INTEGER;
  const pb = typeof b.priority === 'number' ? b.priority : Number.MAX_SAFE_INTEGER;
  if (pa !== pb) return pa - pb;
  const ca = a.createdAtMs ?? Number.MAX_SAFE_INTEGER;
  const cb = b.createdAtMs ?? Number.MAX_SAFE_INTEGER;
  if (ca !== cb) return ca - cb;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Urutan mesin yang dipin ke job saat dibuat: mesin yang online dan masih punya kapasitas lebih dulu (menurut
 * prioritas), lalu yang sibuk, lalu yang offline. Mesin yang dicabut tidak ikut.
 */
export function machineClaimOrder(
  machines: MachineForOrder[],
  nowMs: number,
  offlineAfterMs = OFFLINE_AFTER_MS,
): string[] {
  const rank: Record<MachineStatus, number> = { online: 0, busy: 1, offline: 2, revoked: 3 };
  return machines
    .map((m) => ({ m, st: machineStatus(m, nowMs, offlineAfterMs) }))
    .filter((x) => x.st !== 'revoked')
    .sort((x, y) => rank[x.st] - rank[y.st] || byPriority(x.m, y.m))
    .map((x) => x.m.id);
}

/**
 * Berapa lama mesin ini masih harus menahan diri sebelum mengambil job (0 = boleh sekarang). Mesin ke-r di
 * `machineOrder` boleh mengambil setelah r × `stepMs` sejak job dibuat, jadi mesin yang lebih utama mendapat
 * kesempatan dulu, dan mesin utama yang sibuk/mati/tidak bisa mengerjakan job itu tidak pernah menahan antrean.
 * Tanpa `machineOrder` (job lama), mesin di luar daftar (baru terdaftar), atau job yang sudah pernah dicoba
 * (lease habis) → langsung boleh.
 */
export function claimDelayMs(
  job: { machineOrder?: unknown; createdAtMs?: number | null; attempts?: number },
  machineId: string,
  nowMs: number,
  stepMs = CLAIM_STEP_MS,
): number {
  const order = Array.isArray(job.machineOrder) ? job.machineOrder : null;
  if (!order || (job.attempts ?? 0) > 0 || job.createdAtMs == null) return 0;
  const r = order.indexOf(machineId);
  if (r <= 0) return 0;
  return Math.max(0, job.createdAtMs + r * stepMs - nowMs);
}
