#!/usr/bin/env node
// Fake Muse MSP host for scenarios. MODE (rewritten on install) picks the
// timeout settle with no answer, or waiting for the user's answer command.
import * as NodeFS from "node:fs";
import * as NodeReadline from "node:readline";

const MODE = "timeout";
// Timeout mode settles when this file appears (the scenario creates it after
// pasting); the literal is rewritten with the scenario's trigger path.
const SETTLE_TRIGGER = "__SETTLE_TRIGGER__";

if (process.argv.length > 2 && !process.argv.includes("serve")) {
  // Maintenance/usage probes (--version, usage --json) get a harmless reply.
  process.stdout.write(process.argv.includes("--version") ? "muse 0.0.0-fake\n" : "{}\n");
  process.exit(0);
}

const send = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const notify = (method, params) => send({ method, params });

let pendingQuestion;
let turnId;
let sessionId = "fake-session";

const settle = (extra = {}) => {
  if (!pendingQuestion) return;
  notify("userInput/settled", {
    userInputId: pendingQuestion,
    sessionId,
    turnId,
    ...extra,
  });
  pendingQuestion = undefined;
  notify("turn/completed", { sessionId, turnId, terminal: "completed" });
};

for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
  let frame;
  try {
    frame = JSON.parse(line);
  } catch {
    continue;
  }
  const { id, method, params } = frame;
  if (id === undefined || method === undefined) continue;
  switch (method) {
    case "initialize":
      send({
        id,
        result: {
          experimentalApi: false,
          grantedCapabilities: ["sessionMcp"],
          museHome: "/tmp/t3-fake-muse-home",
          platformFamily: "unix",
          platformOs: "linux",
          schema: {
            fingerprint: "sha256:eae467ab60cb9a5d5af4de616830f065e59375c987fd59269c8cc33ed2a1137f",
            version: 1,
          },
          serverInfo: { name: "fake-muse-host", version: "0.0.0" },
          sessionDurability: "durable",
          userAgent: "fake-muse-host/0.0.0",
        },
      });
      break;
    case "session/start":
    case "session/resume":
      sessionId = params?.sessionId ?? sessionId;
      send({
        id,
        result: {
          session: {
            sessionId,
            modelId: null,
            activeTurnId: null,
          },
        },
      });
      break;
    case "turn/start": {
      turnId = params?.commandId ?? "fake-turn";
      send({ id, result: { turnId } });
      pendingQuestion = "fake-question-1";
      notify("userInput/requested", {
        userInputId: pendingQuestion,
        sessionId,
        turnId,
        questions: [
          {
            id: "approach",
            header: "Approach",
            question: "Which approach works best here?",
            options: [{ label: "Small" }, { label: "Large" }],
            selection: { mode: "single" },
          },
        ],
      });
      if (MODE === "timeout") {
        const poll = setInterval(() => {
          if (NodeFS.existsSync(SETTLE_TRIGGER)) {
            clearInterval(poll);
            settle();
          }
        }, 250);
        poll.unref();
      }
      break;
    }
    case "userInput/answer":
      send({ id, result: {} });
      if (MODE === "answered") {
        settle({ response: { answers: params?.answers ?? [] } });
      }
      break;
    default:
      send({ id, result: {} });
  }
}
