import {
  doc,
  updateDoc,
  serverTimestamp,
  onSnapshot,
  query,
  collection,
  where,
  runTransaction,
  Timestamp,
  getDoc,
  type DocumentData,
} from 'firebase/firestore';
import { cleanupOrphanAppRuns } from './jobs/app-verify.js';
import { withActivity } from './jobs/activity.js';
import { platform, arch } from 'node:os';
import { claimDelayMs, machineMayTakeJob, type AgentInfo, type JobConfig } from '@chefjuno/shared';
import { connect, type FbSession } from './fb.js';
import type { Credentials } from './creds.js';
import { cfg, DAEMON_VERSION } from './env.js';
import type { AgentName, AgentRunner } from './agents/types.js';
import { ClaudeRunner } from './agents/claude.js';
import { CodexRunner } from './agents/codex.js';

export interface JobDoc extends DocumentData {
  type: string;
  status: string;
  attempts?: number;
  config?: JobConfig;
  /** urutan mesin menurut prioritas, dipin Functions saat job dibuat */
  machineOrder?: string[];
  /** id user GitHub peminta; mesin pribadi hanya mengambil job pemiliknya */
  requesterId?: string | null;
  /** mesin pribadi peminta yang hidup saat job dibuat (kesempatan pertama) dan jeda untuk mesin lain */
  ownerMachines?: string[];
  ownerHoldMs?: number;
  createdAt?: Timestamp | null;
}

export type JobHandler = (ctx: JobContext) => Promise<void>;

function personalForOf(v: unknown): string | null {
  return typeof v === 'string' && v ? v : null;
}

/** Kapasitas job sekaligus per mesin: 1–4 (default 1). */
export const MAX_CONCURRENCY = 4;
/**
 * Jenis job yang boleh diambil mesin ini sekarang. Uji aplikasi: hanya di mesin yang punya emulator (bukan --no-app),
 * dan satu per mesin — emulator & akun uji hanya satu jalur, jadi uji kedua tetap antre (bukan menunggu kunci emulator
 * sampai batas waktu lalu dilewati).
 */
export function mayClaimType(type: string, s: { noApp: boolean; appRunning: boolean }): boolean {
  if (type !== 'app-verify') return true;
  return !s.noApp && !s.appRunning;
}

export function clampConcurrency(v: unknown): number {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) ? Math.min(MAX_CONCURRENCY, Math.max(1, n)) : 1;
}

export interface JobContext {
  id: string;
  job: JobDoc;
  agent: AgentRunner;
  session: FbSession;
  creds: Credentials;
  daemon: Daemon;
  /** aborted saat job dibatalkan (status `cancelled` di Firestore) */
  signal?: AbortSignal;
}

export interface DaemonOptions {
  creds: Credentials;
  /** Agent yang boleh dipakai (`--agents claude,codex`) */
  allowAgents?: AgentName[];
  /** `--no-app`: mesin tanpa emulator/profil uji — tidak mengambil job uji aplikasi (diambil mesin lain) */
  noApp?: boolean;
  runners?: AgentRunner[];
  handler?: JobHandler;
  log?: (msg: string) => void;
  /** Pembaruan mandiri (rilis `releases/daemon`); tanpa ini mesin tidak pernah memperbarui dirinya. */
  updater?: DaemonUpdater;
}

/** Cara mesin memperbarui dirinya (lihat updater.ts); dipisah supaya bisa diuji tanpa git/npm sungguhan. */
export interface DaemonUpdater {
  head(): Promise<string | null>;
  plan(
    target: string,
  ): Promise<{ ok: true; from: string; to: string } | { ok: false; reason: string; upToDate?: boolean }>;
  apply(plan: { from: string; to: string }): Promise<{ ok: true } | { ok: false; reason: string }>;
  /** keluar supaya supervisor menyalakan kode baru */
  restart(): void;
}

export class Daemon {
  session!: FbSession;
  agents: Partial<Record<AgentName, AgentInfo>> = {};
  runners: Partial<Record<AgentName, AgentRunner>> = {};
  private lastUsed: Record<AgentName, number> = { claude: 0, codex: 0 };
  private timer: NodeJS.Timeout | null = null;
  private unsub: (() => void) | null = null;
  private running = new Set<string>();
  /** uji aplikasi yang sedang berjalan: satu per mesin (emulator & akun uji hanya satu jalur) */
  private appRunning: string | null = null;
  private unsubMachine: (() => void) | null = null;
  private concurrency = 1;
  /** mesin pribadi: id user GitHub pemiliknya (diatur dari dashboard, berlaku tanpa restart); null = mesin bersama */
  private personalFor: string | null = null;
  private stopped = false;
  /** Jeda sementara pengambilan job (dipakai demo untuk menahan job tetap antre). */
  paused = false;
  /** commit kode yang sedang berjalan (null bila bukan checkout git) */
  commit: string | null = null;
  /** rilis baru menunggu dipasang: berhenti mengambil job, perbarui begitu mesin kosong */
  private draining = false;
  private release: string | null = null;
  private failedRelease: string | null = null;
  private updating = false;
  private reportedCurrent = false;
  private unsubRelease: (() => void) | null = null;
  private lastQueued: { id: string; job: JobDoc }[] = [];
  /** job yang sedang ditahan karena giliran mesin yang lebih utama: dicoba lagi saat giliran mesin ini tiba */
  private deferred = new Map<string, NodeJS.Timeout>();
  readonly log: (msg: string) => void;

  constructor(private readonly opts: DaemonOptions) {
    this.log = opts.log ?? ((m) => console.log(m));
  }

  get machineId() {
    return this.opts.creds.machineId;
  }

  /** Deteksi agent (minimal satu wajib lolos), login, heartbeat, dengarkan job. */
  async start() {
    const runners = this.opts.runners ?? [new ClaudeRunner(), new CodexRunner()];
    for (const r of runners) {
      if (this.opts.allowAgents && !this.opts.allowAgents.includes(r.name)) continue;
      const info = await r.detect();
      if (!info) {
        this.log(`· ${r.name}: tidak ditemukan`);
        continue;
      }
      this.agents[r.name] = info;
      if (info.enabled) {
        this.runners[r.name] = r;
        this.log(`✓ ${r.name} ${info.version} (langganan, isolasi ${info.isolation})`);
      } else this.log(`⚠ ${r.name}: ${info.warning}`);
    }
    if (!Object.keys(this.runners).length)
      throw new Error('Tidak ada agent langganan yang siap (Claude Code claude.ai atau Codex ChatGPT).');
    this.session = await connect(this.opts.creds);
    const m = await getDoc(doc(this.session.db, `machines/${this.machineId}`));
    this.concurrency = clampConcurrency(m.get('concurrency'));
    this.personalFor = personalForOf(m.get('personalFor'));
    // kapasitas bisa diubah admin dari dashboard kapan saja → berlaku tanpa restart
    this.unsubMachine = onSnapshot(
      doc(this.session.db, `machines/${this.machineId}`),
      (s) => {
        const personal = personalForOf(s.get('personalFor'));
        if (personal !== this.personalFor) {
          this.personalFor = personal;
          this.log(
            personal ? 'mesin pribadi: hanya mengambil job pemiliknya' : 'mesin bersama: mengambil job siapa pun',
          );
          this.rescan();
        }
        const next = clampConcurrency(s.get('concurrency'));
        if (next === this.concurrency) return;
        const more = next > this.concurrency;
        this.concurrency = next;
        this.log(`kapasitas mesin: ${next} job sekaligus`);
        if (more) this.rescan();
      },
      (err) => this.log(`listener mesin error: ${err.message}`),
    );
    if (this.opts.updater) {
      this.commit = await this.opts.updater.head().catch(() => null);
      this.unsubRelease = onSnapshot(
        doc(this.session.db, 'releases/daemon'),
        (s) => this.onRelease(typeof s.get('commit') === 'string' ? String(s.get('commit')) : null),
        (err) => this.log(`listener rilis error: ${err.message}`),
      );
    }
    await this.heartbeat();
    this.timer = setInterval(
      () => void this.heartbeat().catch((e) => this.log(`heartbeat gagal: ${e.message}`)),
      cfg.heartbeatMs(),
    );
    // app sisa job uji yang terputus (restart/crash) dimatikan sebelum menerima job baru
    await cleanupOrphanAppRuns((m) => this.log(m)).catch((e: Error) =>
      this.log(`pembersihan sisa uji gagal: ${e.message}`),
    );
    this.listen();
    this.log(`Mesin ${this.machineId} online${this.opts.noApp ? ' (tanpa uji aplikasi)' : ''}. Menunggu job…`);
  }

  async heartbeat() {
    await updateDoc(doc(this.session.db, `machines/${this.machineId}`), {
      lastSeenAt: serverTimestamp(),
      agents: this.agents,
      currentJobIds: [...this.running],
      daemonVersion: DAEMON_VERSION,
      daemonCommit: this.commit,
      platform: `${platform()}-${arch()}`,
    });
  }

  private listen() {
    const q = query(collection(this.session.db, 'jobs'), where('status', '==', 'queued'));
    this.unsub = onSnapshot(
      q,
      (snap) => {
        this.lastQueued = snap.docs.map((d) => ({ id: d.id, job: d.data() as JobDoc }));
        for (const d of this.lastQueued) this.kick(d.id, d.job);
      },
      (err) => this.log(`listener error: ${err.message}`),
    );
  }

  /** Pilih agent untuk job: hormati config.preferredAgent; 'any' → yang paling lama tidak dipakai. */
  pickAgent(job: JobDoc): AgentRunner | null {
    const pref = job.config?.preferredAgent ?? 'any';
    if (pref !== 'any') return this.runners[pref] ?? null;
    const avail = (Object.keys(this.runners) as AgentName[]).sort((a, b) => this.lastUsed[a] - this.lastUsed[b]);
    return avail.length ? this.runners[avail[0]]! : null;
  }

  async tryClaim(id: string, job: JobDoc) {
    if (this.stopped || this.paused || this.draining || this.running.has(id) || this.running.size >= this.concurrency)
      return;
    if (!mayClaimType(job.type, { noApp: !!this.opts.noApp, appRunning: !!this.appRunning })) return;
    // mesin pribadi melewati job orang lain (firestore.rules juga menolaknya)
    if (!machineMayTakeJob({ personalFor: this.personalFor }, job)) return;
    const agent = this.pickAgent(job);
    if (!agent) return; // mesin hanya meng-claim job yang bisa ia kerjakan
    // prioritas mesin: beri mesin yang lebih utama kesempatan dulu, lalu coba lagi saat giliran mesin ini tiba
    const wait = claimDelayMs(
      {
        machineOrder: job.machineOrder,
        createdAtMs: job.createdAt?.toMillis?.() ?? null,
        attempts: job.attempts,
        ownerMachines: job.ownerMachines,
        ownerHoldMs: job.ownerHoldMs,
      },
      this.machineId,
      Date.now(),
      cfg.claimStepMs(),
    );
    if (wait > 0) {
      if (!this.deferred.has(id))
        this.deferred.set(
          id,
          setTimeout(() => {
            this.deferred.delete(id);
            const latest = this.lastQueued.find((q) => q.id === id);
            if (latest) this.kick(id, latest.job);
          }, wait + 250),
        );
      return;
    }
    const ref = doc(this.session.db, `jobs/${id}`);
    this.running.add(id);
    if (job.type === 'app-verify') this.appRunning = id;
    let claimed: JobDoc | null;
    try {
      claimed = await runTransaction(this.session.db, async (tx) => {
        const s = await tx.get(ref);
        if (!s.exists() || s.get('status') !== 'queued') return null;
        const data = s.data() as JobDoc;
        tx.update(ref, {
          status: 'claimed',
          machineId: this.machineId,
          attempts: (data.attempts ?? 0) + 1,
          claimedAt: serverTimestamp(),
          leaseExpiresAt: Timestamp.fromMillis(Date.now() + cfg.leaseMs()),
          updatedAt: serverTimestamp(),
        });
        return data;
      });
    } catch {
      claimed = null; // kalah balapan dengan mesin lain
    }
    if (!claimed) {
      this.running.delete(id);
      if (this.appRunning === id) this.appRunning = null;
      return;
    }
    this.lastUsed[agent.name] = Date.now();
    this.log(`→ job ${id} (${claimed.type}) diambil, agent ${agent.name}`);
    await this.heartbeat().catch(() => undefined);
    const renew = setInterval(
      () =>
        void updateDoc(ref, {
          leaseExpiresAt: Timestamp.fromMillis(Date.now() + cfg.leaseMs()),
          updatedAt: serverTimestamp(),
        }).catch(() => undefined),
      cfg.leaseRenewMs(),
    );
    // pembatalan: status `cancelled` (tombol Batalkan / digantikan commit baru) → hentikan agent job ini
    const abort = new AbortController();
    const unsubJob = onSnapshot(
      ref,
      (s) => {
        if (s.get('status') === 'cancelled' && !abort.signal.aborted) {
          this.log(`⏹ job ${id} dibatalkan — agent dihentikan`);
          abort.abort();
        }
      },
      () => undefined,
    );
    try {
      if (!this.opts.handler) throw new Error('Handler job belum dipasang.');
      const ctx: JobContext = {
        id,
        job: claimed,
        agent,
        session: this.session,
        creds: this.opts.creds,
        daemon: this,
        signal: abort.signal,
      };
      // aktivitas agent (berpikir, alat, keputusan) dicatat per langkah untuk dashboard
      ctx.agent = withActivity(agent, () => ctx);
      await this.opts.handler(ctx);
    } catch (e) {
      // job dibatalkan: statusnya sudah `cancelled`, jangan ditimpa "gagal"
      if (abort.signal.aborted) return;
      this.log(`✗ job ${id} gagal: ${(e as Error).message}`);
      const stage = (e as { stage?: string }).stage ?? 'daemon';
      await updateDoc(ref, {
        status: 'failed',
        error: { stage, message: String((e as Error).message).slice(0, 500) },
        finishedAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      }).catch((err) => this.log(`tidak bisa menandai gagal: ${err.message}`));
    } finally {
      unsubJob();
      clearInterval(renew);
      this.running.delete(id);
      if (this.appRunning === id) this.appRunning = null;
      await this.heartbeat().catch(() => undefined);
      // rilis menunggu → perbarui bila sudah kosong; selain itu job lain yang antre selama mesin sibuk tidak memicu
      // snapshot baru → coba lagi
      if (this.draining) void this.maybeUpdate();
      else this.rescan();
    }
  }

  /** Rilis daemon berubah: commit lain dari yang berjalan → berhenti mengambil job dan perbarui saat kosong. */
  onRelease(target: string | null) {
    this.release = target;
    const wanted = !!target && target !== this.commit && target !== this.failedRelease;
    if (target && target === this.commit && !this.reportedCurrent) {
      this.reportedCurrent = true;
      void this.setUpdate('current');
    }
    if (!wanted) {
      if (this.draining) {
        this.draining = false;
        this.rescan();
      }
      return;
    }
    if (!this.draining) {
      this.draining = true;
      this.log(
        `⬆ rilis daemon ${target!.slice(0, 7)} tersedia — tidak mengambil job baru, diperbarui setelah job berjalan selesai`,
      );
    }
    void this.maybeUpdate();
  }

  private async setUpdate(status: string, reason?: string) {
    try {
      await updateDoc(doc(this.session.db, `machines/${this.machineId}`), {
        update: { target: this.release, status, reason: reason ? reason.slice(0, 300) : null, at: serverTimestamp() },
      });
    } catch {
      // status pembaruan hanya informasi untuk dashboard; jangan menggagalkan pembaruan
    }
  }

  /** Pasang rilis bila mesin kosong. Gagal/dilewati → catat alasannya, jangan coba rilis yang sama lagi, lanjut kerja. */
  async maybeUpdate() {
    const u = this.opts.updater;
    if (!u || !this.draining || this.updating || this.running.size > 0 || this.stopped || !this.release) return;
    this.updating = true;
    const target = this.release;
    try {
      await this.setUpdate('updating');
      const plan = await u.plan(target);
      if (!plan.ok) {
        if (!plan.upToDate) {
          this.failedRelease = target;
          this.log(`⚠ pembaruan ke ${target.slice(0, 7)} dilewati: ${plan.reason}`);
          await this.setUpdate('skipped', plan.reason);
        } else await this.setUpdate('current');
        this.draining = false;
        this.rescan();
        return;
      }
      const res = await u.apply(plan);
      if (!res.ok) {
        this.failedRelease = target;
        this.log(`✗ pembaruan ke ${target.slice(0, 7)} gagal: ${res.reason}`);
        await this.setUpdate('failed', res.reason);
        this.draining = false;
        this.rescan();
        return;
      }
      this.log(`✓ daemon diperbarui ke ${target.slice(0, 7)} — menyalakan ulang`);
      await this.setUpdate('restarting');
      await this.stop();
      u.restart();
    } catch (e) {
      this.failedRelease = target;
      this.log(`✗ pembaruan gagal: ${(e as Error).message}`);
      await this.setUpdate('failed', (e as Error).message);
      this.draining = false;
      this.rescan();
    } finally {
      this.updating = false;
    }
  }

  /** Coba ambil lagi job antre yang terakhir terlihat. */
  /** Coba ambil job tanpa menunggu; error (mis. mesin dihentikan di tengah claim) dicatat, tidak jadi unhandled rejection. */
  private kick(id: string, job: JobDoc) {
    this.tryClaim(id, job).catch((e: Error) => {
      if (!this.stopped) this.log(`gagal mengambil job ${id}: ${e.message}`);
    });
  }

  rescan() {
    for (const d of this.lastQueued) this.kick(d.id, d.job);
  }

  async stop() {
    this.stopped = true;
    this.unsubMachine?.();
    this.unsubMachine = null;
    this.unsubRelease?.();
    this.unsubRelease = null;
    if (this.timer) clearInterval(this.timer);
    for (const t of this.deferred.values()) clearTimeout(t);
    this.deferred.clear();
    this.unsub?.();
    await this.session?.close().catch(() => undefined);
  }
}
