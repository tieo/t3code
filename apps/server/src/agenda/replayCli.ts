// `t3 agenda replay` without a server: the Agenda assistant's replay over a copy of a state
// directory, opened read-only. The model runs on the copy's own provider settings, or at an
// endpoint the caller names, over the Anthropic Messages or the OpenAI chat completions protocol
// (a model bridge, OpenRouter), in which case no provider starts.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as TextGenerationLive from "../textGeneration/TextGenerationLive.ts";
import { makeReplay } from "./Assistant.ts";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import type { AgendaAssistantReplayInput } from "@t3tools/contracts/agendaAssistant";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { TextGenerationError } from "@t3tools/contracts/git";

export interface ReplayEndpoint {
  readonly protocol: "anthropic" | "openai";
  /** Base URL ending in /v1. */
  readonly url: string;
  readonly apiKey: Redacted.Redacted<string>;
  readonly model: string;
}

const isTextGenerationError = Schema.is(TextGenerationError);

const unused = () => Effect.die("the replay calls only the Agenda text operation");

const AnthropicAnswer = Schema.Struct({
  content: Schema.Array(Schema.Struct({ text: Schema.optional(Schema.String) })),
});
const OpenAiAnswer = Schema.Struct({
  choices: Schema.Array(
    Schema.Struct({ message: Schema.Struct({ content: Schema.NullOr(Schema.String) }) }),
  ),
});

const messagesModel = (endpoint: ReplayEndpoint | null, http: HttpClient.HttpClient) =>
  TextGeneration.TextGeneration.of({
    generateCommitMessage: unused,
    generatePrContent: unused,
    generateBranchName: unused,
    generateThreadTitle: unused,
    generateReviewGuide: unused,
    generateTranscriptionPostProcessing: unused,
    generateAgendaText: Effect.fn("AgendaReplay.generateAgendaText")(
      function* (input) {
        if (endpoint === null) return yield* Effect.die("build only");
        const anthropic = endpoint.protocol === "anthropic";
        const model = input.modelSelection.model;
        const request = anthropic
          ? HttpClientRequest.post(`${endpoint.url}/messages`).pipe(
              HttpClientRequest.setHeaders({
                "x-api-key": Redacted.value(endpoint.apiKey),
                "anthropic-version": "2023-06-01",
              }),
              // The pack and open items first, cached; the message last.
              HttpClientRequest.bodyJson({
                model,
                max_tokens: 4000,
                ...(input.system === undefined
                  ? {}
                  : {
                      system: [
                        { type: "text", text: input.system, cache_control: { type: "ephemeral" } },
                      ],
                    }),
                messages: [{ role: "user", content: input.prompt }],
              }),
            )
          : HttpClientRequest.post(`${endpoint.url}/chat/completions`).pipe(
              HttpClientRequest.bearerToken(Redacted.value(endpoint.apiKey)),
              HttpClientRequest.bodyJson({
                model,
                max_tokens: 4000,
                messages: [
                  ...(input.system === undefined
                    ? []
                    : [{ role: "system", content: input.system }]),
                  { role: "user", content: input.prompt },
                ],
              }),
            );
        const response = yield* request.pipe(Effect.flatMap(http.execute));
        if (response.status < 200 || response.status >= 300) {
          const body = yield* response.text;
          return yield* new TextGenerationError({
            operation: "generateAgendaText",
            detail: `HTTP ${response.status}: ${body.slice(0, 300)}`,
          });
        }
        const answer = anthropic
          ? (yield* HttpClientResponse.schemaBodyJson(AnthropicAnswer)(response)).content
              .map((part) => part.text ?? "")
              .join("")
          : ((yield* HttpClientResponse.schemaBodyJson(OpenAiAnswer)(response)).choices[0]?.message
              .content ?? "");
        return { answer, ranOn: input.modelSelection };
      },
      (effect) =>
        effect.pipe(
          Effect.mapError((cause) =>
            isTextGenerationError(cause)
              ? cause
              : new TextGenerationError({
                  operation: "generateAgendaText",
                  detail: cause.message,
                  cause,
                }),
          ),
        ),
    ),
  });

export const runReplay = (
  config: ServerConfig.ServerConfig["Service"],
  request: AgendaAssistantReplayInput,
  endpoint: ReplayEndpoint | null,
) =>
  Effect.flatMap(makeReplay, (replay) =>
    replay(
      endpoint === null
        ? request
        : {
            ...request,
            modelSelection: {
              instanceId: ProviderInstanceId.make("replay-endpoint"),
              model: endpoint.model,
            },
          },
    ),
  ).pipe(
    Effect.provide(
      (endpoint === null && !request.buildOnly
        ? TextGenerationLive.layerStandalone
        : Layer.effect(
            TextGeneration.TextGeneration,
            Effect.gen(function* () {
              return messagesModel(endpoint, yield* HttpClient.HttpClient);
            }),
          ).pipe(
            Layer.provideMerge(FetchHttpClient.layer),
            Layer.provideMerge(TextGenerationLive.layerServerSettings),
          )
      ).pipe(
        // Read-only: the replay reads the copy, and nothing is written to it.
        Layer.provideMerge(NodeSqliteClient.layer({ filename: config.dbPath, readonly: true })),
        Layer.provideMerge(ServerConfig.layer(config)),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Effect.scoped,
  );
