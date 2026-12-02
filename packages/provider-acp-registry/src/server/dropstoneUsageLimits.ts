import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Hex from "effect/encoding/Hex";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import * as HostProcess from "@t3tools/shared/HostProcess";

const DROPSTONE_USAGE_URL = "https://server.dropstone.io/api/usage";
const DROPSTONE_USAGE_DASHBOARD_URL = "https://dropstone.io/dashboard/usage";

const DropstoneAuthFile = Schema.Struct({
  dropstone: Schema.optional(Schema.Struct({ type: Schema.Literal("api"), key: Schema.String })),
});
const decodeAuthFile = Schema.decodeEffect(Schema.fromJsonString(DropstoneAuthFile));

const DropstoneWeeklyUsage = Schema.Struct({
  percentage: Schema.Finite,
  resetsAt: Schema.DateTimeUtcFromString,
});
const DropstoneUsageResponse = Schema.Struct({
  planLabel: Schema.optional(Schema.String),
  weekly: DropstoneWeeklyUsage,
});

/** Pure mapping from Dropstone's weekly pool to subscription-limit windows. */
export function dropstoneUsageResponseToLimits(input: {
  readonly checkedAt: string;
  readonly percentage: number;
  readonly resetsAt: string;
}): ServerProviderUsageLimits {
  const windows: ServerProviderUsageWindow[] = [
    {
      id: "dropstone_weekly",
      kind: "weekly",
      label: "Dropstone · Weekly",
      windowDurationMins: 7 * 24 * 60,
      usedPercent: clampPercent(input.percentage),
      resetsAt: input.resetsAt,
    },
  ];
  return {
    ...makeUsageLimits({ checkedAt: input.checkedAt, windows }),
    externalUsage: { label: "Dropstone dashboard", url: DROPSTONE_USAGE_DASHBOARD_URL },
  };
}

/** Reads the Dropstone CLI sign-in and polls its weekly usage pool. */
export const readDropstoneUsageLimits = Effect.fn("readDropstoneUsageLimits")(function* (input: {
  readonly enabled: boolean;
  readonly environment: NodeJS.ProcessEnv;
}) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const unsupported = makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
  if (!input.enabled) return unsupported;

  return yield* Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const env = input.environment;
    const dataHome =
      env.XDG_DATA_HOME ||
      path.join(
        env.HOME || env.USERPROFILE || (yield* HostProcess.HomeDirectory),
        ".local",
        "share",
      );
    const authPath = path.join(dataHome, "dropstone-cli", "auth.json");
    const contents = yield* fs.readFileString(authPath).pipe(
      Effect.catchTags({
        PlatformError: (error) =>
          error.reason._tag === "NotFound" ? Effect.succeed("{}") : Effect.fail(error),
      }),
    );
    const auth = yield* decodeAuthFile(contents);
    const apiKey = auth.dropstone?.key.trim();
    if (!apiKey) return unsupported;

    const client = yield* HttpClient.HttpClient;
    const response = yield* client.execute(
      HttpClientRequest.get(DROPSTONE_USAGE_URL).pipe(HttpClientRequest.bearerToken(apiKey)),
    );
    // A rejected key means the stored sign-in is not usable, not a transient failure.
    if (response.status === 401 || response.status === 403) return unsupported;
    const body = yield* HttpClientResponse.filterStatusOk(response).pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(DropstoneUsageResponse)),
    );
    const digest = yield* Digest.Digest;
    // Unkeyed hashes match across environments; the JWT resists offline guessing.
    const credentialFingerprint = yield* digest
      .digest(Digest.sha256, new TextEncoder().encode(`dropstone\0${apiKey}`))
      .pipe(Effect.map(Hex.encode), Effect.orDie);
    return {
      ...dropstoneUsageResponseToLimits({
        checkedAt,
        percentage: body.weekly.percentage,
        resetsAt: DateTime.formatIso(body.weekly.resetsAt),
      }),
      credentialFingerprint,
    };
  }).pipe(
    Effect.timeout("5 seconds"),
    Effect.orElseSucceed(() =>
      makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: "Dropstone could not read usage.",
      }),
    ),
  );
});
