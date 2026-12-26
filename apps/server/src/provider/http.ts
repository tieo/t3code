import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { annotateEnvironmentRequest, requireEnvironmentScope } from "../auth/http.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderReadout from "./ProviderReadout.ts";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "providers",
  Effect.fnUntraced(function* (handlers) {
    const readout = yield* ProviderReadout.ProviderReadout;
    const projects = yield* ProjectService.ProjectService;

    return handlers
      .handle(
        "readout",
        Effect.fn("environment.providers.readout")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          return yield* readout.read(
            args.query.after === undefined ? {} : { after: args.query.after },
          );
        }),
      )
      .handle(
        "catalog",
        Effect.fn("environment.providers.catalog")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          return yield* readout.catalog(args.query);
        }),
      )
      .handle(
        "refreshCatalog",
        Effect.fn("environment.providers.refreshCatalog")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          const { cwd } = args.payload;
          const scanCwd = yield* projects.workspaceScanDirectory(cwd);
          return yield* readout.refreshCatalog({ cwd, scanCwd });
        }),
      );
  }),
);
