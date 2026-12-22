import {
  AuthOrchestrationReadScope,
  EnvironmentHttpApi,
  requiredScopesForServerSettingsUpdate,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import {
  annotateEnvironmentRequest,
  failEnvironmentInternal,
  failEnvironmentInvalidRequest,
  requireEnvironmentScope,
} from "./auth/http.ts";
import * as ServerSettings from "./serverSettings.ts";

// HTTP clients (the CLI) read secret references and http usage sources, as current Settings clients do.
const HTTP_SETTINGS_CLIENT: ServerSettings.SettingsClient = {
  secretReferences: true,
  httpUsageLimitSources: true,
};

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "settings",
  Effect.fnUntraced(function* (handlers) {
    const serverSettings = yield* ServerSettings.ServerSettingsService;

    return handlers
      .handle(
        "read",
        Effect.fn("environment.settings.read")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          const settings = yield* serverSettings.getSettings.pipe(
            Effect.catch((cause) => failEnvironmentInternal("settings_read_failed", cause)),
          );
          return ServerSettings.redactServerSettingsForClient(settings, HTTP_SETTINGS_CLIENT);
        }),
      )
      .handle(
        "update",
        Effect.fn("environment.settings.update")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          for (const scope of requiredScopesForServerSettingsUpdate(args.payload)) {
            yield* requireEnvironmentScope(scope);
          }
          const { patch, providerInstanceMutation } = args.payload;
          // Settings resolves device hosts on this server's network before it saves them.
          if (patch.deviceHosts !== undefined) {
            return yield* failEnvironmentInvalidRequest("invalid_command");
          }
          const settings = yield* (
            providerInstanceMutation === undefined
              ? serverSettings.updateSettings(patch)
              : serverSettings.updateProviderInstance(providerInstanceMutation, patch)
          ).pipe(Effect.catch((cause) => failEnvironmentInternal("settings_update_failed", cause)));
          return ServerSettings.redactServerSettingsForClient(settings, HTTP_SETTINGS_CLIENT);
        }),
      );
  }),
);
