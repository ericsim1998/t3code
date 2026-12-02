import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { dropstoneUsageResponseToLimits } from "./dropstoneUsageLimits.ts";

const UsageResponse = Schema.Struct({
  planLabel: Schema.optional(Schema.String),
  weekly: Schema.Struct({ percentage: Schema.Finite, resetsAt: Schema.String }),
});
const decodeResponse = Schema.decodeUnknownEffect(UsageResponse);

describe("dropstoneUsageResponseToLimits", () => {
  it.effect("maps the weekly pool to a weekly window", () =>
    Effect.gen(function* () {
      const limits = dropstoneUsageResponseToLimits({
        checkedAt: "2026-12-02T13:50:00.000Z",
        percentage: 3,
        resetsAt: "2026-12-08T05:35:14.789Z",
      });
      assert.strictEqual(limits.windows.length, 1);
      assert.deepStrictEqual(limits.windows[0], {
        id: "dropstone_weekly",
        kind: "weekly",
        label: "Dropstone · Weekly",
        windowDurationMins: 7 * 24 * 60,
        usedPercent: 3,
        resetsAt: "2026-12-08T05:35:14.789Z",
      });
      assert.deepStrictEqual(limits.externalUsage, {
        label: "Dropstone dashboard",
        url: "https://dropstone.io/dashboard/usage",
      });
      assert.isUndefined(limits.unavailable);
    }),
  );

  it.effect("clamps out-of-range percentages", () =>
    Effect.gen(function* () {
      const over = dropstoneUsageResponseToLimits({
        checkedAt: "2026-12-02T13:50:00.000Z",
        percentage: 140,
        resetsAt: "2026-12-08T05:35:14.789Z",
      });
      assert.strictEqual(over.windows[0]?.usedPercent, 100);
      const negative = dropstoneUsageResponseToLimits({
        checkedAt: "2026-12-02T13:50:00.000Z",
        percentage: Number.NEGATIVE_INFINITY,
        resetsAt: "2026-12-08T05:35:14.789Z",
      });
      assert.strictEqual(negative.windows[0]?.usedPercent, 0);
    }),
  );

  it.effect("decodes the live Dropstone response shape", () =>
    Effect.gen(function* () {
      const body = {
        plan: "pro",
        planLabel: "Pro",
        isActive: true,
        weekly: {
          allowance: 52000,
          used: 1614,
          remaining: 50386,
          percentage: 3,
          resetsAt: "2026-12-08T05:35:14.789Z",
          windowStarted: true,
        },
      };
      const decoded = yield* decodeResponse(body);
      assert.strictEqual(decoded.weekly.percentage, 3);
      assert.strictEqual(decoded.weekly.resetsAt, "2026-12-08T05:35:14.789Z");
    }),
  );
});
