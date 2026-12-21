import type {
  AiQuotaPlanCatalog,
  AiQuotaPlanProvider,
  AiQuotaPlanRow,
  AiQuotaPolicy,
  QuotaTier,
} from "../../src/services/ai-quota-plans.js";
import { setActiveQuotaCatalog } from "../../src/services/ai-quota-plans.js";

/**
 * Test doubles for the backend-owned quota catalog + policy. Production code
 * loads app-pay /internal/pay/ai-quota-plans; unit tests inject a controllable
 * in-memory catalog and activate it for the synchronous policy helpers.
 */

export type TestPlanPatch = Partial<Omit<AiQuotaPlanRow, "tier">>;

const BASE_PLANS: Record<QuotaTier, Omit<AiQuotaPlanRow, "tier">> = {
  free: {
    priceYuan: 0,
    fiveHourTokens: 6000,
    dailyTokens: 30000,
    monthlyTokens: 300000,
    codingPlanDailyTurns: 0,
  },
  vip: {
    priceYuan: 48,
    fiveHourTokens: 320000,
    dailyTokens: 1600000,
    monthlyTokens: 48000000,
    codingPlanDailyTurns: 100,
  },
  svip: {
    priceYuan: 148,
    fiveHourTokens: 986667,
    dailyTokens: 4933333,
    monthlyTokens: 148000000,
    codingPlanDailyTurns: 300,
  },
  promax: {
    priceYuan: 248,
    fiveHourTokens: 1653333,
    dailyTokens: 8266667,
    monthlyTokens: 248000000,
    codingPlanDailyTurns: 600,
  },
};

export const BASE_TEST_POLICY: AiQuotaPolicy = {
  enabled: false,
  fiveHourMinutes: 300,
  bucketMinutes: 5,
  degradeAtPercent: { free: 50, vip: 80, svip: 90, promax: 95 },
  l1MaxOutputTokens: 2048,
  costSoftMicroYuan: { free: 0, vip: 0, svip: 0, promax: 0 },
  costGuardEnabled: false,
  costGuardMicroYuan: { free: 3000000, vip: 480000000, svip: 1480000000, promax: 2480000000 },
  prices: {
    "z-ai/glm-5.3-flash": { input: 0.188, output: 6.48 },
    "z-ai/glm-5.3": { input: 0.5, output: 12 },
    "openai/gpt-6.1-terra": { input: 1.5, output: 20 },
    "openai/gpt-6.1-terra-pro": { input: 5, output: 60 },
    "anthropic/claude-sonnet-5.5": { input: 2, output: 25 },
    "deepseek/deepseek-v4.1-flash": { input: 0.2, output: 2 },
  },
  modelWeights: {},
  kindTokenCost: {
    chat_images: 2000,
    generate: 8000,
    grade: 3000,
    ocr: 1500,
    board: 2500,
    academic_analysis: 12000,
    academic_validation: 6000,
    academic_export: 2000,
    academic_experiment: 30000,
    office_export: 1500,
    coding_plan: 0,
  },
  externalModels: [],
};

export function makeTestQuotaPolicy(overrides: Partial<AiQuotaPolicy> = {}): AiQuotaPolicy {
  return structuredClone({ ...BASE_TEST_POLICY, ...overrides });
}

export function makeTestPlanCatalog(
  overrides: Partial<Record<QuotaTier, TestPlanPatch>> = {},
  referencePricePerMTok = 10,
  policyOverrides: Partial<AiQuotaPolicy> = {},
): AiQuotaPlanCatalog {
  const plans = {} as Record<QuotaTier, AiQuotaPlanRow>;
  for (const tier of ["free", "vip", "svip", "promax"] as QuotaTier[]) {
    plans[tier] = { tier, ...BASE_PLANS[tier], ...(overrides[tier] ?? {}) };
  }
  return { referencePricePerMTok, plans, policy: makeTestQuotaPolicy(policyOverrides) };
}

export function testPlanProvider(catalog: AiQuotaPlanCatalog): AiQuotaPlanProvider {
  return {
    get: async () => {
      setActiveQuotaCatalog(catalog);
      return catalog;
    },
  };
}

/** Mutable catalog + policy for tests that adjust values between service calls. */
export class TestPlanState {
  referencePricePerMTok = 10;
  plans: Record<QuotaTier, AiQuotaPlanRow> = makeTestPlanCatalog().plans;
  policy: AiQuotaPolicy = makeTestQuotaPolicy();

  reset(): void {
    this.referencePricePerMTok = 10;
    this.plans = makeTestPlanCatalog().plans;
    this.policy = makeTestQuotaPolicy();
    this.activate();
  }

  set(tier: QuotaTier, patch: TestPlanPatch): void {
    this.plans = {
      ...this.plans,
      [tier]: { ...this.plans[tier], ...patch, tier },
    };
  }

  setPolicy(patch: Partial<AiQuotaPolicy>): void {
    this.policy = { ...this.policy, ...patch };
    this.activate();
  }

  catalog(): AiQuotaPlanCatalog {
    return {
      referencePricePerMTok: this.referencePricePerMTok,
      plans: { ...this.plans },
      policy: structuredClone(this.policy),
    };
  }

  activate(): void {
    setActiveQuotaCatalog(this.catalog());
  }

  provider(): AiQuotaPlanProvider {
    return {
      get: async () => {
        const catalog = this.catalog();
        setActiveQuotaCatalog(catalog);
        return catalog;
      },
    };
  }
}
