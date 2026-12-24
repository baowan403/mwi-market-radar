import type { PlayerProfile, SkillingAction } from '../profile/types';
import { calculateCoinify, calculateDecompose, type CatalystRank } from './alchemy';
import { calculateTransmute } from './transmute';
import { actionBuffs, type ActionBuffs } from './buffs';
import type { NormalizedStrategyGameData } from './game-data';
import { calculateManufactureAction, calculateGatherAction } from './manufacture-adapter';
import type { MarketPriceBook } from './price-book';
import type { StrategyStepResult } from './types';
import { calculateWorkflow, type WorkflowResult } from './workflow';
import { enrichProfileWithBestLoadout, isTeaManual } from './optimal-loadout';
import { findOptimalTeasForAlchemy, createTeaBuffLookup } from './tea-optimizer';
import { discoverCombinations } from './combinations';
import { createTwoStepTeaOptimizer } from './workflow-teas';

const MANUFACTURING_ACTIONS = new Set<SkillingAction>([
  'cheesesmithing', 'crafting', 'tailoring', 'cooking', 'brewing',
]);
const GATHERING_ACTIONS = new Set<SkillingAction>([
  'milking', 'foraging', 'woodcutting',
]);
const CATALYST_RANKS: CatalystRank[] = [0, 1, 2];

/**
 * 驗證狀態 — 用於 MK Parity Audit 硬分層治理。
 *
 * - `'verified'`：具備 MWI Runtime 直接證據且公式吻合。
 * - `'mk-parity'`：與 MK 在合理 tolerance（離散量一致，日利差 ≤ 1%）內一致。
 * - `'disputed'`：Radar 與 MK 存在重大分歧尚未解釋。
 * - `'unverified'`：尚未有 MK 或 Runtime 基準。
 */
export type VerificationStatus = 'verified' | 'mk-parity' | 'disputed' | 'unverified';

export interface StrategyCandidate {
  connections?: import('./workflow').WorkflowConnection[];
  primaryOutputHrids?: string[];
  id: string;
  kind: 'manufacture' | 'workflow' | 'transmute' | 'decompose' | 'coinify' | 'decompose-coinify' | 'gather';
  title: string;
  path: string[];
  profitPerHour: number;
  profitPerDay: number;
  costPerHour: number;
  incomePerHour: number;
  workingCapital24h: number;
  steps: StrategyStepResult[];

  /**
   * MK Parity Audit 驗證狀態。
   * Top 推薦預設僅允許 'verified' 或 'mk-parity'。
   * 預設值為 'unverified'，待審計腳本批量標記。
   */
  verificationStatus: VerificationStatus;
}

export interface StrategyCandidateResult {
  coverageNote?: string;
  candidates: StrategyCandidate[];
  diagnostics: string[];
}

/**
 * Keep materially different path variants when profit and capital trade off.
 * A variant disappears only when another is no worse on both dimensions and
 * strictly better on at least one. Exact ties are collapsed deterministically.
 */
export function selectParetoStrategyVariants(
  candidates: readonly StrategyCandidate[],
): StrategyCandidate[] {
  const groups = new Map<string, StrategyCandidate[]>();
  for (const candidate of candidates) {
    const key = `${candidate.kind}:${candidate.path.join('->')}:${JSON.stringify(candidate.connections??[])}`;
    const group = groups.get(key) ?? [];
    group.push(candidate);
    groups.set(key, group);
  }
  return [...groups.values()].flatMap((group) => {
    const ordered = [...group].sort((left, right) => left.id.localeCompare(right.id));
    return ordered.filter((candidate, index) => !ordered.some((other, otherIndex) => {
      if (other === candidate) return false;
      const same = other.profitPerHour === candidate.profitPerHour
        && other.workingCapital24h === candidate.workingCapital24h;
      if (same) return otherIndex < index;
      return other.profitPerHour >= candidate.profitPerHour
        && other.workingCapital24h <= candidate.workingCapital24h
        && (other.profitPerHour > candidate.profitPerHour
          || other.workingCapital24h < candidate.workingCapital24h);
    }));
  });
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function manufacturingAction(hrid: string): SkillingAction | null {
  const action = hrid.split('/')[2] as SkillingAction | undefined;
  return action && MANUFACTURING_ACTIONS.has(action) ? action : null;
}

function gatheringAction(hrid: string): SkillingAction | null {
  const action = hrid.split('/')[2] as SkillingAction | undefined;
  return action && GATHERING_ACTIONS.has(action) ? action : null;
}

function titleFor(hrid: string, data: NormalizedStrategyGameData): string {
  return data.itemsByHrid.get(hrid)?.name ?? hrid;
}

function isDrink(itemHrid: string, data: NormalizedStrategyGameData): boolean {
  return data.itemsByHrid.get(itemHrid)?.categoryHrid === '/item_categories/drink'
    || itemHrid.endsWith('_tea')
    || itemHrid.endsWith('_coffee');
}

function stepPath(step: StrategyStepResult, data: NormalizedStrategyGameData): string[] {
  if (step.action === 'alchemy' && step.inputs[0]) {
    return [step.inputs[0].itemHrid, step.outputHrid];
  }
  const input = step.inputs.find((flow) => flow.market && !isDrink(flow.itemHrid, data))?.itemHrid;
  return [...(input ? [input] : []), step.outputHrid];
}

function candidateFromStep(
  step: StrategyStepResult,
  kind: StrategyCandidate['kind'],
  data: NormalizedStrategyGameData,
): StrategyCandidate | null {
  // A low-frequency resource can pay for most of the action. Use its market
  // capacity for the standalone row, keeping the recipe's actual links intact.
  if ((kind === 'gather' || kind === 'transmute') && step.ledger) {
    const { physical, economic } = step.ledger;
    const primary = Object.keys(physical.outputUnitsPerSuccess).reduce((best, id) =>
      (economic.outputValuations[id]?.netValuePerHour ?? 0) >
      (economic.outputValuations[best]?.netValuePerHour ?? 0) ? id : best, step.outputHrid);
    if (primary !== step.outputHrid) step = { ...step, outputHrid: primary };
  }
  if (!step.valid || step.profitPerHour === null || step.costPerHour === null || step.incomePerHour === null) return null;
  return {
    id: step.id,
    kind,
    title: titleFor(step.outputHrid, data),
    path: stepPath(step, data),
    profitPerHour: step.profitPerHour,
    profitPerDay: step.profitPerHour * 24,
    costPerHour: step.costPerHour,
    incomePerHour: step.incomePerHour,
    workingCapital24h: step.costPerHour * 24,
    steps: [step],
    verificationStatus: 'unverified',
  };
}

function candidateFromWorkflow(
  workflow: WorkflowResult,
  kind: 'workflow' | 'decompose-coinify',
  data: NormalizedStrategyGameData,
): StrategyCandidate | null {
  if (!workflow.valid || workflow.profitPerHour === null || workflow.costPerHour === null || workflow.incomePerHour === null) return null;
  const last = workflow.steps.at(-1)!;
  const firstStep = workflow.steps[0];
  const isFirstGather = firstStep && (
    firstStep.action === 'milking' || firstStep.action === 'woodcutting' || firstStep.action === 'foraging'
  );
  const firstInput = isFirstGather
    ? undefined
    : firstStep?.action === 'alchemy'
      ? firstStep.inputs[0]?.itemHrid
      : workflow.inputs.find((flow) => flow.market && !isDrink(flow.itemHrid, data))?.itemHrid;
  return {
    id: workflow.id,
    kind,
    title: titleFor(last.outputHrid, data),
    path: [...(firstInput ? [firstInput] : []), ...workflow.steps.map((step) => step.outputHrid)],
    profitPerHour: workflow.profitPerHour,
    profitPerDay: workflow.profitPerHour * 24,
    costPerHour: workflow.costPerHour,
    incomePerHour: workflow.incomePerHour,
    workingCapital24h: workflow.costPerHour * 24,
    steps: workflow.steps,
    verificationStatus: 'unverified',
  };
}

function consumersByInput(data: NormalizedStrategyGameData): Map<string, string[]> {
  const result = new Map<string, string[]>();
  const add = (inputHrid: string, actionHrid: string) => {
    const actions = result.get(inputHrid) ?? [];
    actions.push(actionHrid);
    result.set(inputHrid, actions);
  };
  for (const [actionHrid, detail] of data.actionsByHrid) {
    if (!manufacturingAction(actionHrid)) continue;
    if (typeof detail.upgradeItemHrid === 'string') add(detail.upgradeItemHrid, actionHrid);
    for (const input of detail.inputItems ?? []) add(input.itemHrid, actionHrid);
  }
  return result;
}

export function buildStrategyCandidates(options: {
  profile: PlayerProfile;
  data: NormalizedStrategyGameData;
  prices: MarketPriceBook;
  /** Optional single-skill scope for repeated equipment counterfactuals. Default stays all skills. */
  actions?: readonly SkillingAction[];
  includeCombinations?: boolean;
}): StrategyCandidateResult {
  const { data, prices } = options;
  const allowed = (action: SkillingAction) => !options.actions || options.actions.includes(action);
  const profile = enrichProfileWithBestLoadout(options.profile, data);
  const teaBuffs = createTeaBuffLookup(profile, data);
  const candidateMap = new Map<string, StrategyCandidate>();
  const alchemySteps: StrategyStepResult[] = [];
  const diagnostics: string[] = [];
  const buffCache = new Map<SkillingAction, ActionBuffs>();
  const buffsFor = (action: SkillingAction): ActionBuffs => {
    const cached = buffCache.get(action);
    if (cached) return cached;
    const calculated = actionBuffs(profile, action, data);
    buffCache.set(action, calculated);
    return calculated;
  };
  const stepCache = new Map<string, StrategyStepResult | null>();
  const manufactureStep = (actionHrid: string): StrategyStepResult | null => {
    if (stepCache.has(actionHrid)) return stepCache.get(actionHrid) ?? null;
    const action = manufacturingAction(actionHrid);
    if (!action || !allowed(action)) return null;
    try {
      const step = calculateManufactureAction({
        actionHrid, profile, data, prices, teaBuffs,
      });
      stepCache.set(actionHrid, step);
      return step;
    } catch {
      stepCache.set(actionHrid, null);
      diagnostics.push(actionHrid);
      return null;
    }
  };
  const addCandidate = (candidate: StrategyCandidate | null): void => {
    if (!candidate) return;
    const current = candidateMap.get(candidate.id);
    if (!current || candidate.profitPerHour > current.profitPerHour) candidateMap.set(candidate.id, candidate);
  };

  const actionHrids = [...data.actionsByHrid.keys()].filter((hrid) => manufacturingAction(hrid));
  for (const actionHrid of actionHrids) {
    const step = manufactureStep(actionHrid);
    if (step) addCandidate(candidateFromStep(step, 'manufacture', data));
  }

  const gatherStep = (actionHrid: string): StrategyStepResult | null => {
    if (stepCache.has(actionHrid)) return stepCache.get(actionHrid) ?? null;
    const action = gatheringAction(actionHrid);
    if (!action || !allowed(action)) return null;
    try {
      const step = calculateGatherAction({
        actionHrid, profile, data, prices, buffs: buffsFor(action), teaBuffs,
      });
      stepCache.set(actionHrid, step);
      return step;
    } catch {
      stepCache.set(actionHrid, null);
      diagnostics.push(actionHrid);
      return null;
    }
  };

  const gatheringActionHrids = [...data.actionsByHrid.keys()].filter((hrid) => gatheringAction(hrid));
  for (const actionHrid of gatheringActionHrids) {
    const step = gatherStep(actionHrid);
    if (step) addCandidate(candidateFromStep(step, 'gather', data));
  }

  const consumers = consumersByInput(data);
  const walk = (path: StrategyStepResult[], seenOutputs: Set<string>): void => {
    if (path.length >= 2) {
      try { addCandidate(candidateFromWorkflow(calculateWorkflow(path), 'workflow', data)); } catch { /* diagnostic only */ }
    }
    if (path.length >= 7) return;
    const outputHrid = path.at(-1)!.outputHrid;
    for (const consumerHrid of consumers.get(outputHrid) ?? []) {
      const next = manufactureStep(consumerHrid);
      if (!next || seenOutputs.has(next.outputHrid)) continue;
      walk([...path, next], new Set([...seenOutputs, next.outputHrid]));
    }
  };
  for (const step of stepCache.values()) {
    if (step) walk([step], new Set([step.outputHrid]));
  }

  if (allowed('alchemy')) {
  const alchemyBuffs = buffsFor('alchemy');
  for (const [itemHrid, rawItem] of data.itemsByHrid) {
    const detail = record(record(rawItem)?.alchemyDetail);
    if (!detail) continue;
    const transmuteDrops = Array.isArray(detail.transmuteDropTable)
      ? detail.transmuteDropTable
      : [];
    const hasTransmute = transmuteDrops.length > 0
      && typeof detail.transmuteSuccessRate === 'number'
      && Number.isFinite(detail.transmuteSuccessRate);
    const hasDecompose = detail.decomposeItems !== null && detail.decomposeItems !== undefined;
    const canCoinify = detail.isCoinifiable === true;
    const decompositions: StrategyStepResult[] = [];
    const isManualTea = isTeaManual(profile, 'alchemy');
    const hasDecomposeMarketPrices = hasDecompose
      && prices.ask(itemHrid) !== null
      && (detail.decomposeItems as Array<{ itemHrid?: string }> ?? []).some((out) => out.itemHrid && prices.bid(out.itemHrid) !== null);
    const hasCoinifyMarketPrices = canCoinify && prices.ask(itemHrid) !== null;
    const hasTransmuteMarketPrices = hasTransmute
      && prices.ask(itemHrid) !== null
      && transmuteDrops.some((rawDrop) => {
        const drop = record(rawDrop);
        return typeof drop?.itemHrid === 'string'
          && drop.itemHrid !== itemHrid
          && prices.bid(drop.itemHrid) !== null;
      });

    if (hasTransmute) {
      for (const catalystRank of CATALYST_RANKS) {
        try {
          let step = calculateTransmute({
            itemHrid, catalystRank, profile, data, prices, buffs: alchemyBuffs,
          });
          if (!isManualTea && hasTransmuteMarketPrices) {
            const opt = findOptimalTeasForAlchemy({
              kind: 'transmute', itemHrid, catalystRank, enhancementLevel: 0, profile, data, prices,
              calculateFn: calculateTransmute, teaBuffs,
            });
            if (opt.profitPerHour !== null && opt.profitPerHour > (step.profitPerHour ?? -Infinity)) {
              const stepProfile = {
                ...profile,
                actions: { ...profile.actions, alchemy: { ...profile.actions.alchemy, teas: opt.teas } },
              };
              step = calculateTransmute({
                itemHrid, catalystRank, profile: stepProfile, data, prices, buffs: opt.buffs,
              });
            }
          }
          alchemySteps.push(step);
          addCandidate(candidateFromStep(step, 'transmute', data));
        } catch { diagnostics.push(`transmute:${itemHrid}:c${catalystRank}`); }
      }
    }

    if (hasDecompose) {
      for (const catalystRank of CATALYST_RANKS) {
        try {
          let step = calculateDecompose({
            itemHrid, catalystRank, enhancementLevel: 0, profile, data, prices, buffs: alchemyBuffs,
          });
          if (!isManualTea && hasDecomposeMarketPrices) {
            const opt = findOptimalTeasForAlchemy({
              kind: 'decompose', itemHrid, catalystRank, enhancementLevel: 0, profile, data, prices,
              calculateFn: calculateDecompose, teaBuffs,
            });
            if (opt.profitPerHour !== null && opt.profitPerHour > (step.profitPerHour ?? -Infinity)) {
              const stepProfile = {
                ...profile,
                actions: { ...profile.actions, alchemy: { ...profile.actions.alchemy, teas: opt.teas } },
              };
              step = calculateDecompose({
                itemHrid, catalystRank, enhancementLevel: 0, profile: stepProfile, data, prices, buffs: opt.buffs,
              });
            }
          }
          decompositions.push(step);
          alchemySteps.push(step);
          addCandidate(candidateFromStep(step, 'decompose', data));
        } catch { diagnostics.push(`decompose:${itemHrid}:c${catalystRank}`); }
      }
    }
    if (canCoinify) {
      for (const catalystRank of CATALYST_RANKS) {
        try {
          let step = calculateCoinify({ itemHrid, catalystRank, profile, data, prices, buffs: alchemyBuffs });
          if (!isManualTea && hasCoinifyMarketPrices) {
            const opt = findOptimalTeasForAlchemy({
              kind: 'coinify', itemHrid, catalystRank, enhancementLevel: 0, profile, data, prices,
              calculateFn: calculateCoinify, teaBuffs,
            });
            if (opt.profitPerHour !== null && opt.profitPerHour > (step.profitPerHour ?? -Infinity)) {
              const stepProfile = {
                ...profile,
                actions: { ...profile.actions, alchemy: { ...profile.actions.alchemy, teas: opt.teas } },
              };
              step = calculateCoinify({ itemHrid, catalystRank, profile: stepProfile, data, prices, buffs: opt.buffs });
            }
          }
          alchemySteps.push(step);
          addCandidate(candidateFromStep(step, 'coinify', data));
        } catch { diagnostics.push(`coinify:${itemHrid}:c${catalystRank}`); }
      }
    }
    for (const decompose of decompositions) {
      const outputItem = record(data.itemsByHrid.get(decompose.outputHrid));
      if (record(outputItem?.alchemyDetail)?.isCoinifiable !== true) continue;
      for (const catalystRank of CATALYST_RANKS) {
        try {
          const coinify = calculateCoinify({
            itemHrid: decompose.outputHrid, catalystRank, profile, data, prices, buffs: alchemyBuffs,
          });
          addCandidate(candidateFromWorkflow(calculateWorkflow([decompose, coinify]), 'decompose-coinify', data));
        } catch { diagnostics.push(`decompose-coinify:${itemHrid}:${decompose.id}:c${catalystRank}`); }
      }
    }
  }

  }
  if(options.includeCombinations!==false)for(const combined of discoverCombinations([...stepCache.values()].filter((s):s is StrategyStepResult=>s!==null).concat(alchemySteps),data,prices))addCandidate(combined);
  const optimizeTwoStepTeas = createTwoStepTeaOptimizer(profile, data, prices);
  return {
    coverageNote:options.includeCombinations===false?undefined:'組合搜尋最多3步；每個起點保留8個候選，非完整窮舉。已找到的兩步路徑按整鏈收益選茶。',
    candidates: selectParetoStrategyVariants([...candidateMap.values()].map(optimizeTwoStepTeas)).sort((left, right) => (
      right.profitPerDay - left.profitPerDay || left.id.localeCompare(right.id)
    )),
    diagnostics,
  };
}

