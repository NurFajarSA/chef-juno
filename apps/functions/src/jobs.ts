import { FieldValue, Timestamp, type DocumentReference } from 'firebase-admin/firestore';
import { DEFAULT_SETTINGS, PROMPT_KEYS, machineClaimOrder, machineStatus, type JobConfig } from '@chefjuno/shared';
import { db } from './admin.js';
import { offlineAfterMs } from './params.js';
import { activeSkillVersions } from './skills.js';

export async function jobConfig(): Promise<JobConfig> {
  const s = (await db().doc('settings/global').get()).data() ?? {};
  return {
    preferredAgent: s.preferredAgent ?? DEFAULT_SETTINGS.preferredAgent,
    models: s.models ?? {},
    agentMaxTurns: s.agentMaxTurns ?? DEFAULT_SETTINGS.agentMaxTurns,
    maxDiffBytes: s.maxDiffBytes ?? DEFAULT_SETTINGS.maxDiffBytes,
    reviewTimeoutMinutes: s.reviewTimeoutMinutes ?? DEFAULT_SETTINGS.reviewTimeoutMinutes,
    maxInlineComments: Math.min(30, s.maxInlineComments ?? DEFAULT_SETTINGS.maxInlineComments),
    minConfidence: typeof s.minConfidence === 'number' ? s.minConfidence : DEFAULT_SETTINGS.minConfidence,
    // semua temuan (P0–P2) selalu diposting (keputusan pemilik 25 Nov 2026); setting lama diabaikan
    maxPostPriority: 'P2',
    // mode review tidak diatur dari Pengaturan: bawaan mode tujuan; pipeline lama hanya lewat perintah (`lapor @chefjuno dalam`)
    reviewMode: 'auto',
    // tingkat model per peran tidak lagi diatur (default: Sonnet kerja, Opus validasi & reviewer akhir)
    ...(s.tierModels && typeof s.tierModels === 'object' ? { tierModels: s.tierModels } : {}),
    ...(s.tierEffort && typeof s.tierEffort === 'object' ? { tierEffort: s.tierEffort } : {}),
    verifyEnabled: s.verifyEnabled === true,
    appVerifyEnabled: s.appVerifyEnabled === true,
  };
}

/**
 * Versi aktif setiap prompt di registry, dipin ke job saat dibuat. persona & review selalu ada (default v1); prompt cara
 * kerja agent (method, tester, …) hanya dicatat bila sudah ada di registry — tanpa itu mesin memakai bawaannya.
 */
export async function activePromptVersions(): Promise<{ persona: number; review: number } & Record<string, number>> {
  const snaps = await Promise.all(PROMPT_KEYS.map((k) => db().doc(`prompts/${k}`).get()));
  const out: Record<string, number> = { persona: 1, review: 1 };
  snaps.forEach((s, i) => {
    const v = Number(s.get('activeVersion') ?? 0);
    if (v > 0) out[PROMPT_KEYS[i]] = v;
  });
  return out as { persona: number; review: number } & Record<string, number>;
}

export async function anyMachineOnline(nowMs = Date.now()): Promise<boolean> {
  const snap = await db().collection('machines').where('revoked', '==', false).get();
  return snap.docs.some((d) => {
    const m = d.data();
    const st = machineStatus(
      {
        revoked: m.revoked,
        lastSeenAtMs: m.lastSeenAt?.toMillis?.() ?? null,
        currentJobIds: [],
        concurrency: m.concurrency,
      },
      nowMs,
      offlineAfterMs(),
    );
    return st === 'online' || st === 'busy';
  });
}

/**
 * Urutan mesin untuk job baru (prioritas dari halaman Mesin; yang online & longgar lebih dulu). Daemon memakainya
 * untuk memberi mesin yang lebih utama kesempatan pertama mengambil job (lihat `claimDelayMs`).
 */
export async function machineOrderNow(nowMs = Date.now()): Promise<string[]> {
  const snap = await db().collection('machines').where('revoked', '==', false).get();
  return machineClaimOrder(
    snap.docs.map((d) => {
      const m = d.data();
      return {
        id: d.id,
        revoked: m.revoked,
        lastSeenAtMs: m.lastSeenAt?.toMillis?.() ?? null,
        currentJobIds: Array.isArray(m.currentJobIds) ? m.currentJobIds : [],
        concurrency: m.concurrency,
        priority: typeof m.priority === 'number' ? m.priority : null,
        createdAtMs: m.createdAt?.toMillis?.() ?? null,
      };
    }),
    nowMs,
    offlineAfterMs(),
  );
}

export interface RepoRef {
  id: number;
  fullName: string;
  installationId: number;
}

/** Buat job baru (status queued) dengan versi prompt & config yang dipin (§12.4). */
export async function createJob(
  data: Record<string, unknown> & { type: string; repo: RepoRef },
): Promise<DocumentReference> {
  const ref = db().collection('jobs').doc();
  await ref.set({
    status: 'queued',
    attempts: 0,
    machineId: null,
    promptVersions: await activePromptVersions(),
    skillVersions: await activeSkillVersions(),
    config: await jobConfig(),
    machineOrder: await machineOrderNow(),
    github: {},
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
    ...data,
  });
  return ref;
}

export const ACTIVE_STATUSES = ['queued', 'claimed', 'running'];

export async function findActiveReview(repoId: number, prNumber: number, headSha: string) {
  const snap = await db()
    .collection('jobs')
    .where('repo.id', '==', repoId)
    .where('pr.number', '==', prNumber)
    .where('status', 'in', ACTIVE_STATUSES)
    .get();
  return snap.docs.find((d) => d.get('type') === 'review' && d.get('pr.headSha') === headSha) ?? null;
}

export const ts = (ms: number) => Timestamp.fromMillis(ms);
