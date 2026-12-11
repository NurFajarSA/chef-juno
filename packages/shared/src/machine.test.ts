import { describe, it, expect } from 'vitest';
import { CODE_ALPHABET, OFFLINE_AFTER_MS } from './constants.js';
import {
  CLAIM_STEP_MS,
  MACHINE_STATUS_LABEL,
  PERSONAL_HOLD_MS,
  REGISTRATION_CODE_RE,
  claimDelayMs,
  jobRouting,
  machineClaimOrder,
  machineMayTakeJob,
  machineStatus,
  normalizeRegistrationCode,
} from './machine.js';

describe('machineStatus (§12.7)', () => {
  const now = 1_800_000_000_000;

  it('offline threshold default 90 detik', () => {
    expect(OFFLINE_AFTER_MS).toBe(90_000);
  });

  it('revoked menang atas semua status lain', () => {
    expect(machineStatus({ revoked: true, lastSeenAtMs: now, currentJobIds: [] }, now)).toBe('revoked');
    expect(machineStatus({ revoked: true, lastSeenAtMs: null }, now)).toBe('revoked');
  });

  it('offline kalau lastSeenAt > 90 detik lalu', () => {
    expect(machineStatus({ lastSeenAtMs: now - 90_001 }, now)).toBe('offline');
    expect(machineStatus({ lastSeenAtMs: now - 3_600_000, currentJobIds: ['j1'] }, now)).toBe('offline');
  });

  it('tepat 90 detik masih online', () => {
    expect(machineStatus({ lastSeenAtMs: now - 90_000 }, now)).toBe('online');
  });

  it('lastSeenAt kosong → offline', () => {
    expect(machineStatus({ lastSeenAtMs: null }, now)).toBe('offline');
    expect(machineStatus({}, now)).toBe('offline');
  });

  it('busy kalau jumlah job >= concurrency (default 1)', () => {
    expect(machineStatus({ lastSeenAtMs: now, currentJobIds: ['j1'] }, now)).toBe('busy');
    expect(machineStatus({ lastSeenAtMs: now, currentJobIds: ['j1', 'j2'], concurrency: 2 }, now)).toBe('busy');
    expect(machineStatus({ lastSeenAtMs: now, currentJobIds: ['j1', 'j2', 'j3'], concurrency: 2 }, now)).toBe('busy');
  });

  it('online kalau masih ada slot', () => {
    expect(machineStatus({ lastSeenAtMs: now - 1000 }, now)).toBe('online');
    expect(machineStatus({ lastSeenAtMs: now, currentJobIds: [] }, now)).toBe('online');
    expect(machineStatus({ lastSeenAtMs: now, currentJobIds: ['j1'], concurrency: 2 }, now)).toBe('online');
  });

  it('offlineAfterMs bisa di-override', () => {
    expect(machineStatus({ lastSeenAtMs: now - 5_000 }, now, 3_000)).toBe('offline');
    expect(machineStatus({ lastSeenAtMs: now - 2_000 }, now, 3_000)).toBe('online');
  });

  it('label Indonesia', () => {
    expect(MACHINE_STATUS_LABEL).toEqual({ online: 'Online', offline: 'Offline', busy: 'Sibuk', revoked: 'Dicabut' });
  });
});

describe('kode registrasi', () => {
  it('normalizeRegistrationCode: huruf besar, buang spasi/tanda, format XXXX-XXXX', () => {
    expect(normalizeRegistrationCode('abcd-efgh')).toBe('ABCD-EFGH');
    expect(normalizeRegistrationCode(' abcd efgh ')).toBe('ABCD-EFGH');
    expect(normalizeRegistrationCode('ABCDEFGH')).toBe('ABCD-EFGH');
    expect(normalizeRegistrationCode('ab-cd_ef.gh')).toBe('ABCD-EFGH');
  });

  it('panjang bukan 8 tidak diberi tanda hubung', () => {
    expect(normalizeRegistrationCode('abc')).toBe('ABC');
    expect(normalizeRegistrationCode('abcd-efghj')).toBe('ABCDEFGHJ');
    expect(normalizeRegistrationCode('')).toBe('');
  });

  it('REGISTRATION_CODE_RE menerima kode dari CODE_ALPHABET', () => {
    expect(REGISTRATION_CODE_RE.test('ABCD-EFGH')).toBe(true);
    expect(REGISTRATION_CODE_RE.test('2345-6789')).toBe(true);
    expect(REGISTRATION_CODE_RE.test(normalizeRegistrationCode('k7m2 p9qz'))).toBe(true);
  });

  it('REGISTRATION_CODE_RE menolak karakter ambigu, huruf kecil, dan format salah', () => {
    for (const bad of [
      'ABCD-EFG0',
      'ABCD-EFGO',
      'ABCD-EFG1',
      'ABCD-EFGI',
      'ABCD-EFGL',
      'abcd-efgh',
      'ABCDEFGH',
      'ABC-DEFGH',
      'ABCD-EFGHJ',
      ' ABCD-EFGH',
    ])
      expect(REGISTRATION_CODE_RE.test(bad), bad).toBe(false);
  });

  it('REGISTRATION_CODE_RE konsisten dengan CODE_ALPHABET', () => {
    for (const ch of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789') {
      expect(REGISTRATION_CODE_RE.test(`${ch.repeat(4)}-${ch.repeat(4)}`), ch).toBe(CODE_ALPHABET.includes(ch));
    }
  });
});

describe('prioritas mesin', () => {
  const now = 1_800_000_000_000;
  const on = { lastSeenAtMs: now, currentJobIds: [] as string[], concurrency: 1 };

  it('urutan job: online menurut prioritas, lalu sibuk, lalu offline; dicabut tidak ikut', () => {
    const order = machineClaimOrder(
      [
        { id: 'b', ...on, priority: 1 },
        { id: 'a', ...on, priority: 0 },
        { id: 'busy', ...on, priority: -1, currentJobIds: ['j'] },
        { id: 'off', priority: -5, lastSeenAtMs: now - 91_000 },
        { id: 'rev', ...on, priority: -9, revoked: true },
      ],
      now,
    );
    expect(order).toEqual(['a', 'b', 'busy', 'off']);
  });

  it('tanpa prioritas → di belakang yang berprioritas; seri dipecah tanggal daftar lalu id', () => {
    const order = machineClaimOrder(
      [
        { id: 'z', ...on },
        { id: 'y', ...on, createdAtMs: 5 },
        { id: 'x', ...on, createdAtMs: 5 },
        { id: 'p', ...on, priority: 3, createdAtMs: 9 },
      ],
      now,
    );
    expect(order).toEqual(['p', 'x', 'y', 'z']);
  });

  it('mesin pertama langsung; mesin ke-r menunggu r × 20 detik sejak job dibuat', () => {
    const job = { machineOrder: ['a', 'b', 'c'], createdAtMs: now, attempts: 0 };
    expect(CLAIM_STEP_MS).toBe(20_000);
    expect(claimDelayMs(job, 'a', now)).toBe(0);
    expect(claimDelayMs(job, 'b', now)).toBe(20_000);
    expect(claimDelayMs(job, 'c', now + 5_000)).toBe(35_000);
    expect(claimDelayMs(job, 'b', now + 20_000)).toBe(0);
    expect(claimDelayMs(job, 'c', now + 60_000)).toBe(0);
  });

  it('job lama, mesin di luar daftar, atau job yang sudah dicoba → langsung boleh', () => {
    expect(claimDelayMs({ createdAtMs: now }, 'b', now)).toBe(0);
    expect(claimDelayMs({ machineOrder: ['a', 'b'], createdAtMs: now }, 'baru', now)).toBe(0);
    expect(claimDelayMs({ machineOrder: ['a', 'b'], createdAtMs: now, attempts: 1 }, 'b', now)).toBe(0);
    expect(claimDelayMs({ machineOrder: ['a', 'b'], createdAtMs: null }, 'b', now)).toBe(0);
    expect(claimDelayMs({ machineOrder: 'a,b', createdAtMs: now }, 'b', now)).toBe(0);
  });
});

describe('mesin pribadi', () => {
  const now = 1_800_000_000_000;
  const on = { lastSeenAtMs: now, currentJobIds: [] as string[], concurrency: 1 };

  it('mesin pribadi hanya mengambil job yang diminta pemiliknya; mesin bersama mengambil semua', () => {
    const mine = { personalFor: '111' };
    expect(machineMayTakeJob(mine, { requesterId: '111' })).toBe(true);
    expect(machineMayTakeJob(mine, { requesterId: '222' })).toBe(false);
    // job tanpa peminta (indeks, rapor, umpan balik, job lama) bukan untuk mesin pribadi
    expect(machineMayTakeJob(mine, {})).toBe(false);
    expect(machineMayTakeJob(mine, { requesterId: 111 })).toBe(false);
    expect(machineMayTakeJob({}, { requesterId: '222' })).toBe(true);
    expect(machineMayTakeJob({ personalFor: null }, {})).toBe(true);
    expect(machineMayTakeJob({ personalFor: '' }, {})).toBe(true);
  });

  it('job peminta: mesin pribadinya yang hidup di depan, mesin pribadi orang lain tidak ikut', () => {
    const r = jobRouting(
      [
        { id: 'shared1', ...on, priority: 0 },
        { id: 'shared2', ...on, priority: 1 },
        { id: 'mineBusy', ...on, currentJobIds: ['j'], personalFor: '111', priority: 5 },
        { id: 'mineOff', lastSeenAtMs: now - 91_000, personalFor: '111' },
        { id: 'other', ...on, personalFor: '222', priority: 0 },
      ],
      '111',
      now,
    );
    expect(r).toEqual({
      machineOrder: ['mineBusy', 'shared1', 'shared2'],
      ownerMachines: ['mineBusy'],
      ownerHoldMs: PERSONAL_HOLD_MS,
    });
    expect(PERSONAL_HOLD_MS).toBe(180_000);
  });

  it('peminta tanpa mesin pribadi yang hidup → urutan bersama biasa tanpa jeda tambahan', () => {
    const machines = [
      { id: 'shared1', ...on },
      { id: 'mineOff', lastSeenAtMs: now - 91_000, personalFor: '111' },
      { id: 'other', ...on, personalFor: '222' },
    ];
    expect(jobRouting(machines, '111', now)).toEqual({ machineOrder: ['shared1'], ownerMachines: [], ownerHoldMs: 0 });
    expect(jobRouting(machines, null, now)).toEqual({ machineOrder: ['shared1'], ownerMachines: [], ownerHoldMs: 0 });
  });

  it('mesin pribadi peminta langsung; mesin bersama menunggu jeda pemilik + urutannya sendiri', () => {
    const job = {
      machineOrder: ['mine', 'shared1', 'shared2'],
      ownerMachines: ['mine'],
      ownerHoldMs: PERSONAL_HOLD_MS,
      createdAtMs: now,
      attempts: 0,
    };
    expect(claimDelayMs(job, 'mine', now)).toBe(0);
    expect(claimDelayMs(job, 'shared1', now)).toBe(PERSONAL_HOLD_MS);
    expect(claimDelayMs(job, 'shared2', now)).toBe(PERSONAL_HOLD_MS + CLAIM_STEP_MS);
    expect(claimDelayMs(job, 'baru', now)).toBe(PERSONAL_HOLD_MS);
    expect(claimDelayMs(job, 'shared1', now + PERSONAL_HOLD_MS)).toBe(0);
    // lease habis → siapa saja yang boleh, langsung
    expect(claimDelayMs({ ...job, attempts: 1 }, 'shared1', now)).toBe(0);
  });
});
