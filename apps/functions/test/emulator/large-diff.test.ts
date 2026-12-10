import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseUnifiedDiff } from '@chefjuno/shared';
import { clearAuth, clearFirestore } from '../helpers.js';
import { createHarness, type Harness } from '../harness.js';

// Diff PR di atas batas GitHub (406 too_large): peta baris dirakit dari daftar file, atau semua temuan ke "Temuan lain".
let h: Harness;
const posted = async () =>
  (await h.db.collection('jobs').where('type', '==', 'review').get()).docs.filter((d) => d.get('status') === 'posted');

beforeAll(async () => {
  await clearFirestore();
  await clearAuth();
  h = await createHarness();
  await h.startMachine({ agents: ['claude'] });
});
afterAll(async () => {
  await h?.stop();
});

describe('diff terlalu besar untuk GitHub', () => {
  it('406 too_large → komentar inline tetap diposting di baris yang ada di diff (dari endpoint files)', async () => {
    h.mock.diffTooLarge = true;
    await h.comment('lapor @chefjuno');
    await h.waitFor(async () => (await posted()).length === 1, 60_000, 'review terposting');
    expect(h.mock.calls('GET', /\/pulls\/1\/files$/).length).toBeGreaterThan(0);
    const files = parseUnifiedDiff(h.repo.git('diff', `${h.repo.baseSha}...${h.repo.headSha}`));
    expect(h.mock.reviewComments.length).toBeGreaterThan(0);
    for (const c of h.mock.reviewComments) {
      expect(c.side).toBe('RIGHT');
      expect(files.get(c.path)!.rightLines.has(c.line)).toBe(true);
    }
    const body = h.mock.summaryComments('tim/sample-repo', 1)[0].body;
    expect(body).not.toContain('terlalu besar untuk GitHub');
  });

  it('endpoint files juga gagal → ringkasan tetap diposting, semua temuan di "Temuan lain" + catatan', async () => {
    h.mock.diffTooLarge = true;
    h.mock.filesFail = true;
    const before = h.mock.reviews.length;
    await h.comment('@chefjuno lapor');
    await h.waitFor(async () => (await posted()).length === 2, 60_000, 'review kedua terposting');
    expect(h.mock.reviews.length).toBe(before);
    const body = h.mock.summaryComments('tim/sample-repo', 1)[0].body;
    expect(body).toContain('Temuan lain');
    expect(body).toContain('terlalu besar untuk GitHub');
    const failed = (await h.db.collection('jobs').where('type', '==', 'review').get()).docs.filter(
      (d) => d.get('status') === 'failed',
    );
    expect(failed).toHaveLength(0);
  });
});
