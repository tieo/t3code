import * as Schema from "effect/Schema";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderReadout from "../../../provider/ProviderReadout.ts";
import * as ProviderSignInService from "../../../provider/ProviderSignIn.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import {
  ProviderInstanceAddInput,
  ProviderInstanceAddResult,
  ProviderSignIn,
  ProviderSignInInput,
} from "@t3tools/contracts/providerSignIn";
import { ProvidersReadout } from "@t3tools/contracts/providerReadout";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ProviderReadout.ProviderReadout,
    ProviderSignInService.ProviderSignIn,
  ],
};

// Agents in threads reach these through `t3 providers`; listing them to every thread costs context.
const ProvidersReadTool = Tool.make("t3_providers_read", {
  ...shared,
  description:
    "Each provider instance's driver, enabled state, home directory, signed-in account and usage limits.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    after: Schema.optional(
      Schema.String.annotate({
        description:
          "A revision already seen: waits up to 25 seconds for a different one, then answers the current readout.",
      }),
    ),
  }),
  success: ProvidersReadout,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromThreads);

const ProviderAddTool = Tool.make("t3_provider_add", {
  ...shared,
  description:
    "Add a provider instance, such as another Claude seat with its own `home` (absolute; created if missing). It starts disabled until `t3_provider_sign_in` signs it in. The same id, driver and home again changes nothing. Full-access caller only.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...ProviderInstanceAddInput.fields,
  }),
  success: ProviderInstanceAddResult,
})
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromThreads);

const ProviderSignInTool = Tool.make("t3_provider_sign_in", {
  ...shared,
  description:
    "Sign a provider instance in for a person elsewhere. `start` (instanceId, optional expectEmail) returns `url` for the person to open, or `signed_in` at once when the instance already holds expectEmail's account. `verify-existing` requires instanceId and expectEmail and enables only a verified match without opening a new login. `respond` (authId, code) passes the code or redirect URL the page shows; `status` and `cancel` take authId. With expectEmail, another account leaves the instance disabled. Full-access caller only.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...ProviderSignInInput.fields,
  }),
  success: ProviderSignIn,
})
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromThreads);

export const ProvidersToolkit = Toolkit.make(
  ProvidersReadTool,
  ProviderAddTool,
  ProviderSignInTool,
);
