// oxlint-disable effecttsgo/node-builtin-import -- The scenario installs a local fake Muse host binary.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

const PASTED_ANSWER = "deep teal please, the long pasted answer";
const QUESTION_TEXT = "Which approach works best here?";

async function fakeMuseHost(mode: "timeout" | "answered", settleTrigger: string) {
  const source = await NodeFSP.readFile(
    new URL("./fixtures/fake-muse-host.mjs", import.meta.url),
    "utf8",
  );
  return source
    .replace('const MODE = "timeout";', `const MODE = "${mode}";`)
    .replace('"__SETTLE_TRIGGER__"', JSON.stringify(settleTrigger));
}

async function installFakeMuse(
  t3: Parameters<Parameters<typeof test>[2]>[0]["t3"],
  app: Parameters<Parameters<typeof test>[2]>[0]["app"],
  mode: "timeout" | "answered",
) {
  const binaryName = `fake-muse-${mode}.mjs`;
  const project = await t3.project(`Muse ${mode} question demo`, {});
  const settleTrigger = NodePath.join(project, "settle-now");
  await NodeFSP.writeFile(
    NodePath.join(project, binaryName),
    await fakeMuseHost(mode, settleTrigger),
  );
  const binaryPath = NodePath.join(project, binaryName);
  await NodeFSP.chmod(binaryPath, 0o755);
  const instanceId = ProviderInstanceId.make(`scenario-fake-muse-${mode}`);
  await runPromise(
    Effect.gen(function* () {
      const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
      yield* client["server.updateSettings"]({
        patch: {},
        providerInstanceMutation: {
          operation: "upsert",
          instanceId,
          instance: {
            driver: ProviderDriverKind.make("muse"),
            displayName: "Fake Muse",
            enabled: true,
            config: { binaryPath },
          },
        },
      });
    }).pipe(Effect.scoped),
  );
  return { project, instanceId, settleTrigger };
}

async function startWaitingThread(
  project: string,
  instanceId: ReturnType<typeof ProviderInstanceId.make>,
  prompt: string,
) {
  const { cli } = makeState(T3_HOME);
  const started = await runPromise(
    cli(
      [
        "thread",
        "start",
        project,
        prompt,
        "--title",
        "Fake Muse question",
        "--provider",
        instanceId,
        "--model",
        "fake-model",
        "--wait",
        "--json",
      ],
      [2],
    ),
  );
  return JSON.parse(started.stdout) as { threadId: string };
}

test(
  "A Muse question that times out returns the pasted answer to the composer",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const { project, instanceId, settleTrigger } = await installFakeMuse(t3, app, "timeout");
    const { threadId } = await startWaitingThread(project, instanceId, "Ask which approach.");
    await t3.open({ threadId });
    await app.screenshot("thread-opened");

    const composer = browser.locator('[data-chat-composer-form="true"]');
    const question = browser.locator(
      '[data-chat-composer-form="true"] [data-pending-user-input-toggle]',
    );
    await expect(question).toBeVisible({ timeout: 60_000 });
    await app.screenshot("question-card-visible");
    await screen.getByRole("textbox", { name: "Your answer" }).fill(PASTED_ANSWER);
    await app.screenshot("answer-pasted");

    // The fake host settles the question with no answers, as a host timeout does.
    await NodeFSP.writeFile(settleTrigger, "");
    await expect(question).toBeHidden({ timeout: 60_000 });
    await app.screenshot("pasted-answer-after-question-timeout");
    const draft = await composer.getByRole("textbox").inputValue();
    expect(draft).toContain(QUESTION_TEXT);
    expect(draft).toContain(PASTED_ANSWER);
  },
);

test(
  "An answered Muse question does not rescue text into the composer",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const { project, instanceId } = await installFakeMuse(t3, app, "answered");
    const { threadId } = await startWaitingThread(project, instanceId, "Ask which approach.");
    await t3.open({ threadId });

    const composer = browser.locator('[data-chat-composer-form="true"]');
    const question = browser.locator(
      '[data-chat-composer-form="true"] [data-pending-user-input-toggle]',
    );
    await expect(question).toBeVisible({ timeout: 60_000 });
    const textbox = composer.getByRole("textbox");
    await textbox.fill("earlier draft");

    await screen.getByRole("button", { name: /^Small\b/ }).tap();
    await screen.getByRole("button", { name: "Submit answers" }).tap();
    await expect(question).toBeHidden({ timeout: 60_000 });
    await app.screenshot("answered-question-composer-unchanged");
    expect(await textbox.inputValue()).toBe("earlier draft");
  },
);
