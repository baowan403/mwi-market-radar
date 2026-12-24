import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const EXPECTED_COMMIT = '92e02b28a9d5c13dcf2cb030110030f5df488281';
const REPOSITORY = 'https://github.com/Polokikiki/Milkonomy.git';
const projectDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const milkonomyDirectory = process.env.MWI_MILKONOMY_DIR?.trim();

const PREVIOUS_COMMIT = '5abeaee09155ea3e112726d020fa52ad723c51b5';
async function readReference(file: string, commit = EXPECTED_COMMIT) {
  if (milkonomyDirectory) {
    const { execFileSync } = await import('node:child_process');
    return execFileSync('git', ['show', commit + ':' + file],
      { cwd: milkonomyDirectory, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  }
  const response = await fetch('https://raw.githubusercontent.com/Polokikiki/Milkonomy/' + commit + '/' + file,
    { signal: AbortSignal.timeout(25000) });
  if (!response.ok) throw new Error('Reference unavailable: ' + file);
  return response.text();
}

const [gameDataRaw, language, previousRaw] = await Promise.all([
  readReference('public/data/data.json'), readReference('src/locales/lang/zh-tw.ts'),
  readReference('public/data/data.json', PREVIOUS_COMMIT),
]);
const head = EXPECTED_COMMIT;
const gameData = JSON.parse(gameDataRaw);
if (gameData.gameVersion !== 'v1.20261223.0') throw new Error('Unexpected game version');
// Parse the static dictionary without executing any downloaded source.
const translations = JSON.parse(language.replace(/^export default\s+/, '').replace(/^\s*\/\/.*$/gm, ''));
const previousItems = JSON.parse(previousRaw).itemDetailMap;
const additions = Object.keys(gameData.itemDetailMap).filter(id =>
  gameData.itemDetailMap[id].isTradable && !previousItems[id]).sort();

const strategyData = {
  gameVersion: gameData.gameVersion,
  versionTimestamp: gameData.versionTimestamp,
  enhancementLevelTotalBonusMultiplierTable: gameData.enhancementLevelTotalBonusMultiplierTable,
  itemDetailMap: gameData.itemDetailMap,
  itemCategoryDetailMap: gameData.itemCategoryDetailMap,
  actionDetailMap: gameData.actionDetailMap,
  communityBuffTypeDetailMap: gameData.communityBuffTypeDetailMap,
  achievementDetailMap: gameData.achievementDetailMap,
  achievementTierDetailMap: gameData.achievementTierDetailMap,
  personalBuffTypeDetailMap: gameData.personalBuffTypeDetailMap,
  openableLootDropMap: gameData.openableLootDropMap,
  shopItemDetailMap: gameData.shopItemDetailMap,
  houseRoomDetailMap: gameData.houseRoomDetailMap,
};

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, stable(item)]),
    );
  }
  return value;
}

function json(value: unknown): string {
  return `${JSON.stringify(stable(value))}\n`;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

const outputDirectory = path.join(projectDirectory, 'scripts', 'vendor', 'milkonomy');
await mkdir(outputDirectory, { recursive: true });
await writeFile(path.join(outputDirectory, 'new-items.json'), json(additions), 'utf8');
const translationsJson = json(translations);
const strategyDataJson = json(strategyData);

await writeFile(path.join(outputDirectory, 'zh-tw.json'), translationsJson, 'utf8');
await writeFile(path.join(outputDirectory, 'strategy-data.json'), strategyDataJson, 'utf8');
await writeFile(path.join(outputDirectory, 'source.json'), json({
  repository: REPOSITORY,
  commit: EXPECTED_COMMIT,
  previousCommit: PREVIOUS_COMMIT,
  license: 'MIT',
  gameVersion: gameData.gameVersion,
  versionTimestamp: gameData.versionTimestamp,
  files: {
    gameDataSha256: sha256(gameDataRaw),
    translationsSha256: sha256(translationsJson),
    strategyDataSha256: sha256(strategyDataJson),
  },
}), 'utf8');

process.stdout.write(`Imported Milkonomy ${head} (${String(gameData.gameVersion)})\n`);
