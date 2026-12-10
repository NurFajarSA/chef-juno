import { describe, expect, it } from 'vitest';
import { mapToDiff } from '@chefjuno/shared';
import { filesToUnifiedDiff, isDiffTooLarge, loadPrDiffFiles, type PrFileEntry } from '../../src/pr-diff.js';
import type { GH } from '../../src/github.js';

const tooLarge = Object.assign(
  new Error(
    'Sorry, the diff exceeded the maximum number of lines (20000): {"resource":"PullRequest","field":"diff","code":"too_large"}',
  ),
  { status: 406 },
);

const files: PrFileEntry[] = [
  { filename: 'src/a.ts', status: 'modified', patch: '@@ -10,2 +10,3 @@\n x\n-y\n+y2\n+z' },
  { filename: 'src/baru.ts', status: 'added', patch: '@@ -0,0 +1,2 @@\n+satu\n+dua' },
  { filename: 'src/b.ts', previous_filename: 'src/lama.ts', status: 'renamed', patch: '@@ -1,2 +1,2 @@\n a\n-b\n+c' },
  { filename: 'src/hapus.ts', status: 'removed', patch: '@@ -1,1 +0,0 @@\n-x' },
  { filename: 'logo.png', status: 'added' },
];

function fakeOcto(opts: { request?: () => Promise<unknown>; paginate?: () => Promise<unknown> }): GH {
  return {
    request: opts.request ?? (() => Promise.reject(tooLarge)),
    paginate: opts.paginate ?? (() => Promise.resolve(files)),
  } as unknown as GH;
}

describe('isDiffTooLarge', () => {
  it('406/422 dengan too_large → ya; status lain atau pesan lain → tidak', () => {
    expect(isDiffTooLarge(tooLarge)).toBe(true);
    expect(
      isDiffTooLarge(
        Object.assign(new Error('x'), { status: 422, response: { data: { errors: [{ code: 'too_large' }] } } }),
      ),
    ).toBe(true);
    expect(isDiffTooLarge(Object.assign(new Error('Validation Failed'), { status: 422 }))).toBe(false);
    expect(isDiffTooLarge(Object.assign(new Error('too_large'), { status: 500 }))).toBe(false);
    expect(isDiffTooLarge(new Error('too_large'))).toBe(false);
  });
});

describe('loadPrDiffFiles', () => {
  it('diff normal → dipakai apa adanya, endpoint files tidak dipanggil', async () => {
    let paginated = false;
    const diff = 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,1 +1,2 @@\n x\n+y\n';
    const r = await loadPrDiffFiles(
      fakeOcto({
        request: () => Promise.resolve({ data: diff }),
        paginate: () => {
          paginated = true;
          return Promise.resolve([]);
        },
      }),
      'tim',
      'sample-repo',
      1,
    );
    expect(paginated).toBe(false);
    expect(r.note).toBeNull();
    expect([...r.files.get('src/a.ts')!.rightLines]).toEqual([1, 2]);
  });

  it('too_large → dirakit dari daftar file: temuan dipetakan ke baris yang benar', async () => {
    const r = await loadPrDiffFiles(fakeOcto({}), 'tim', 'sample-repo', 1);
    expect(r.note).toBeNull();
    expect(mapToDiff({ path: 'src/a.ts', line: 12, startLine: null }, r.files)).toEqual({
      path: 'src/a.ts',
      line: 12,
      startLine: null,
    });
    expect(mapToDiff({ path: 'src/baru.ts', line: 2, startLine: 1 }, r.files)).toEqual({
      path: 'src/baru.ts',
      line: 2,
      startLine: 1,
    });
    // rename: dipetakan ke path baru
    const renamed = r.files.get('src/b.ts')!;
    expect(renamed.oldPath).toBe('src/lama.ts');
    expect(mapToDiff({ path: 'src/b.ts', line: 2, startLine: null }, r.files)?.line).toBe(2);
    // file dihapus dan file tanpa patch (biner/terlalu besar) → tanpa baris, jadi "Temuan lain"
    expect(mapToDiff({ path: 'src/hapus.ts', line: 1, startLine: null }, r.files)).toBeNull();
    expect(mapToDiff({ path: 'logo.png', line: 1, startLine: null }, r.files)).toBeNull();
    expect(r.files.has('logo.png')).toBe(false);
    // baris di luar hunk tidak dipetakan
    expect(mapToDiff({ path: 'src/a.ts', line: 99, startLine: null }, r.files)).toBeNull();
  });

  it('baris patch yang diawali "--- " di dalam hunk tidak merusak parser', () => {
    const parsed = filesToUnifiedDiff([
      { filename: 'x.md', status: 'modified', patch: '@@ -1,2 +1,2 @@\n--- garis\n+++ garis baru\n sisa' },
    ]);
    expect(parsed).toContain('+++ b/x.md');
  });

  it('endpoint files juga gagal → peta kosong + catatan, tidak melempar', async () => {
    const r = await loadPrDiffFiles(
      fakeOcto({ paginate: () => Promise.reject(new Error('502')) }),
      'tim',
      'sample-repo',
      1,
    );
    expect(r.files.size).toBe(0);
    expect(r.note).toContain('Temuan lain');
  });

  it('galat selain too_large tetap dilempar', async () => {
    await expect(
      loadPrDiffFiles(
        fakeOcto({ request: () => Promise.reject(Object.assign(new Error('boom'), { status: 500 })) }),
        'tim',
        'sample-repo',
        1,
      ),
    ).rejects.toThrow('boom');
  });
});
