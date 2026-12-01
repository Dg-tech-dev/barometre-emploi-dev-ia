import { beforeAll, describe, expect, it } from 'vitest';
import type { Offer } from '../../src/core/offer';
import { compileTaxonomy, loadTaxonomy, type CompiledTaxonomy, type Taxonomy } from '../../src/core/taxonomy';
import type { Review } from '../../src/pipeline/aggregates/review';
import { silentLogger } from '../../src/pipeline/log';
import { dataTaxonomyVersion, offersKey, processRun, reclassifyAll, TAXONOMY_VERSION_KEY } from '../../src/pipeline/process';
import { loadProcessRecord } from '../../src/pipeline/processRecord';
import { SEEN_KEY, seenSnapshotKey } from '../../src/pipeline/seenIndex';
import { getGzipJson, getGzipJsonLines, getJson, setGzipJson, type Stores } from '../../src/storage/store';
import { weekAxis } from '../../web/src/lib/axis';
import type { Meta } from '../../web/src/lib/types';
import { collectRunFixtures, seedRunFrom } from './fixtures';

// Reclassement de tout l'historique (SPEC.md §9.3, lot 6, D66).

// Version tirée de taxonomy.yaml et date fixée avant les runs de test : la revue mensuelle
// change la version et la date du fichier sans toucher à ce test.
let taxonomy: Taxonomy;
let current: CompiledTaxonomy;
let next: CompiledTaxonomy;
let v: number;
let vNext: number;
beforeAll(async () => {
  taxonomy = { ...(await loadTaxonomy()), updated: '2026-10-03' };
  v = taxonomy.version;
  vNext = v + 1;
  current = compileTaxonomy(taxonomy);
  // « PR de taxonomie de test » : un rôle de plus, qui range « Consultant SAP S/4HANA ».
  const nextTaxonomy = structuredClone(taxonomy);
  nextTaxonomy.version = vNext;
  nextTaxonomy.updated = '2026-10-14';
  nextTaxonomy.roles.push({ id: 'consultant_sap', group: 'g1_dev', label: 'Consultant SAP', priority: 10, title: { include: ['\\bsap\\b'] } });
  next = compileTaxonomy(nextTaxonomy);
});

const SAP = 'francetravail:FX00006';
const options = (stores: Stores, t: CompiledTaxonomy, now = Date.parse('2026-10-15T02:00:00Z')) => ({
  stores,
  log: silentLogger,
  taxonomy: t,
  clock: { now: () => now, sleep: async () => {} },
});
const runOffers = async (stores: Stores, runId: string) => (await getGzipJsonLines<Offer>(stores.offers, offersKey(runId))) ?? [];
const file = async <T>(stores: Stores, name: string) => (await getJson<T>(stores.aggregates, name))!;

/** Deux runs traités avec la taxonomie courante : W40 (fixtures), puis W41 sans FX00001. */
async function twoRuns(): Promise<Stores> {
  const stores = await collectRunFixtures(taxonomy, '2026-W40');
  await processRun('2026-W40', options(stores, current));
  await seedRunFrom(stores, '2026-W40', '2026-W41', { without: ['FX00001'] });
  await processRun('2026-W41', options(stores, current));
  return stores;
}

describe('reclassement de l’historique (SPEC.md §9.3)', () => {
  it('à taxonomie inchangée, reproduit le traitement d’origine', async () => {
    const stores = await twoRuns();
    const snapshot = async () => ({
      w40: await runOffers(stores, '2026-W40'),
      w41: await runOffers(stores, '2026-W41'),
      seen: await getGzipJson(stores.index, SEEN_KEY),
      timeseries: await file(stores, 'timeseries.json'),
      titles: await file(stores, 'titles.json'),
      quality: await file(stores, 'quality.json'),
      state: await getJson(stores.state, TAXONOMY_VERSION_KEY),
    });
    const before = await snapshot();
    const report = await reclassifyAll(options(stores, current));
    expect(report).toMatchObject({ from: v, to: v, runs: ['2026-W40', '2026-W41'] });
    expect(await snapshot()).toEqual(before);
  });

  it('applique une nouvelle version à tous les runs, avec son effet et son marqueur', async () => {
    const stores = await twoRuns();
    const w41 = (await loadProcessRecord(stores.state, '2026-W41'))!;
    expect((await runOffers(stores, '2026-W40')).find((o) => o.uid === SAP)?.role).toBe('non_classe');

    const report = await reclassifyAll(options(stores, next));
    expect(report).toMatchObject({ from: v, to: vNext, runs: ['2026-W40', '2026-W41'] });
    for (const runId of ['2026-W40', '2026-W41']) {
      const sap = (await runOffers(stores, runId)).find((o) => o.uid === SAP);
      expect(sap).toMatchObject({ role: 'consultant_sap', group: 'g1_dev', taxonomyVersion: vNext });
      expect(await loadProcessRecord(stores.state, runId)).toMatchObject({ taxonomyVersion: vNext, reclassifiedAt: '2026-10-15T02:00:00.000Z' });
    }
    // Durées du run d'origine gardées ; une offre classée de plus au dernier run.
    const after = (await loadProcessRecord(stores.state, '2026-W41'))!;
    expect(after.durationMs).toBe(w41.durationMs);
    expect(after.counters.classified).toBe(w41.counters.classified + 1);
    const entry = {
      version: vNext,
      date: '2026-10-14',
      appliedAt: '2026-10-15',
      effect: {
        run: '2026-W41',
        before: { classified: w41.counters.classified, retained: w41.counters.retained },
        after: { classified: w41.counters.classified + 1, retained: w41.counters.retained },
      },
    };
    expect(report.effect).toEqual(entry.effect);
    expect(await getJson(stores.state, TAXONOMY_VERSION_KEY)).toEqual({ version: vNext, history: [{ version: v, date: '2026-10-03' }, entry] });
    expect(await dataTaxonomyVersion(stores)).toBe(vNext);

    // Le marqueur de version apparaît sur les courbes hebdomadaires (SPEC.md §14, critère du lot 6).
    const meta = await file<Meta>(stores, 'meta.json');
    expect(meta.taxonomy).toEqual({ version: vNext, updated: '2026-10-14' });
    expect(meta.taxonomyHistory.at(-1)).toEqual(entry);
    expect(weekAxis(meta, ['2026-W40', '2026-W41', '2026-W42']).markers).toEqual([{ index: 2, label: `taxonomie v${vNext}` }]);

    // La revue du mois ne liste plus l'intitulé désormais classé.
    const review = await file<Review>(stores, 'review/2026-10.json');
    expect(review.taxonomy.version).toBe(vNext);
    expect(review.unclassified.map((u) => u.title)).not.toContain('consultant sap s/4hana');
  });

  it('un run traité après une nouvelle version reclasse d’abord l’historique', async () => {
    const stores = await collectRunFixtures(taxonomy, '2026-W40');
    await processRun('2026-W40', options(stores, current));
    await seedRunFrom(stores, '2026-W40', '2026-W41');
    const record = await processRun('2026-W41', options(stores, next));

    expect(record).toMatchObject({ status: 'complete', taxonomyVersion: vNext });
    expect((await runOffers(stores, '2026-W40')).find((o) => o.uid === SAP)).toMatchObject({ role: 'consultant_sap', taxonomyVersion: vNext });
    expect(await loadProcessRecord(stores.state, '2026-W40')).toMatchObject({ taxonomyVersion: vNext });
    expect((await file<Meta>(stores, 'meta.json')).taxonomyHistory.map((h) => h.version)).toEqual([v, vNext]);
  });

  it('écarte les copies d’index des runs plus récents, jamais menés au bout', async () => {
    const stores = await twoRuns();
    await setGzipJson(stores.index, seenSnapshotKey('2026-W42'), { stale: true });
    await reclassifyAll(options(stores, next));
    expect(await stores.index.list('seen-before/')).toEqual(['seen-before/2026-W40.json.gz', 'seen-before/2026-W41.json.gz']);
    // La copie d'avant W41 est l'index rebâti après W40, pas l'ancien.
    const snapshot = await getGzipJson<{ lastRun: string }>(stores.index, seenSnapshotKey('2026-W41'));
    expect(snapshot?.lastRun).toBe('2026-W40');
  });

  it('ne fait rien sans run traité', async () => {
    const stores = await collectRunFixtures(taxonomy, '2026-W40');
    expect(await reclassifyAll(options(stores, next))).toMatchObject({ from: null, to: vNext, runs: [], effect: null });
    expect(await dataTaxonomyVersion(stores)).toBeNull();
  });
});
