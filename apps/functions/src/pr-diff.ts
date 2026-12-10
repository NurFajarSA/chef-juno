import { parseUnifiedDiff, type DiffFile } from '@chefjuno/shared';
import type { GH } from './github.js';

export interface PrFileEntry {
  filename: string;
  status: string;
  previous_filename?: string;
  patch?: string;
}

/** GitHub menolak diff PR di atas 20.000 baris (406 atau 422, kode `too_large`). */
export function isDiffTooLarge(e: unknown): boolean {
  const err = e as { status?: number; message?: string; response?: { data?: unknown } };
  if (err?.status !== 406 && err?.status !== 422) return false;
  const text = `${err.message ?? ''} ${JSON.stringify(err.response?.data ?? '')}`;
  return /too_large|diff exceeded the maximum/i.test(text);
}

/** Susun diff unified dari daftar file PR; file tanpa `patch` (biner atau terlalu besar) dilewati. */
export function filesToUnifiedDiff(files: PrFileEntry[]): string {
  const out: string[] = [];
  for (const f of files) {
    if (!f.patch) continue;
    const oldPath = f.previous_filename ?? f.filename;
    out.push(
      `diff --git a/${oldPath} b/${f.filename}`,
      f.status === 'added' ? '--- /dev/null' : `--- a/${oldPath}`,
      f.status === 'removed' ? '+++ /dev/null' : `+++ b/${f.filename}`,
      f.patch,
    );
  }
  return out.join('\n');
}

export interface PrDiffFiles {
  files: Map<string, DiffFile>;
  /** catatan untuk ringkasan bila peta baris tidak lengkap */
  note: string | null;
}

/** Peta baris diff PR. Diff terlalu besar → dirakit dari endpoint `/files`; kalau itu gagal, peta kosong + catatan. */
export async function loadPrDiffFiles(octo: GH, owner: string, repo: string, prNumber: number): Promise<PrDiffFiles> {
  try {
    const diff = (
      await octo.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
        owner,
        repo,
        pull_number: prNumber,
        mediaType: { format: 'diff' },
      })
    ).data as unknown as string;
    return { files: parseUnifiedDiff(String(diff)), note: null };
  } catch (e) {
    if (!isDiffTooLarge(e)) throw e;
  }
  try {
    const listed = (await octo.paginate('GET /repos/{owner}/{repo}/pulls/{pull_number}/files', {
      owner,
      repo,
      pull_number: prNumber,
      per_page: 100,
    })) as PrFileEntry[];
    return { files: parseUnifiedDiff(filesToUnifiedDiff(listed)), note: null };
  } catch {
    return {
      files: new Map(),
      note: 'Diff PR terlalu besar untuk GitHub dan daftar file gagal diambil; semua temuan masuk "Temuan lain".',
    };
  }
}
