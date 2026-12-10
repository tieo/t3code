// A real card (PowerPrompt, Zen corpus c65): his three typed messages, the three unread agent
// messages, the blocks the measured prompt cut them into, and the real Haiku answer.
export const POWERPROMPT_CARD = {
  user: [
    {
      at: "2026-12-10T10:22:46.654Z",
      text: "y\nand then we should consider how we do reloading, i asked this before. also where do we see what costs what, e.g. a regenerate etc. \nand how much costs only a state or aonly a scene or whatever or by diff",
    },
    {
      at: "2026-12-10T10:28:31.062Z",
      text: "yes ok and also by model etc. a user also might wanna use a different model for different actions. e.g. for the diff he's ok with sonnet or haiku but the whole thing like for the final generation should be done with opus",
    },
    {
      at: "2026-12-10T10:36:39.091Z",
      text: "go",
    },
  ],
  agent: [
    {
      at: "2026-12-10T10:37:00.920Z",
      startedBy: "the user",
      text: "Writing the UI spec first, then the build brief.",
    },
    {
      at: "2026-12-10T10:38:03.229Z",
      startedBy: "the user",
      text: "The build has started, in two parts.\n\n1. **UI spec** written first: [spec/ui.yaml](/home/user/projects/code/powerprompt/spec/ui.yaml) (4420597). It lists every screen of F, its states, and what each input does there, Esc and the mouse wheel included. Tests later check each input against it.\n2. **First part of the app**, being built now by [powerprompt web client: shell and playground](t3-thread://v2/x) as `packages/web`:\n   - **Stack:** React with React Aria for the controls and CodeMirror as the editor.\n   - **Preview page** first, showing every part of the app in each of its states.\n   - **Screens:** the editor screen, the menu with Ctrl+K, settings, overview, present and first run, all with the real clocks data.\n   - **Live words:** changed words reach the stage in under 100 ms, and the stage follows the cursor.\n   - **Saving:** the talk saves to a folder, or into the browser where folder access isn't available.\n   - **Tests:** inputs checked against the spec, random sequences of edits and cursor moves, and a layout check at three widths. Finally it gets compared with mock frames 1 and 2.\n\nNext, after this part: generation through `/v1` (automatic updates with a daily limit, a model per action, spend tracking), then the web package for dotfiles to deploy. The Sonnet and Opus cost runs are still going.",
    },
    {
      at: "2026-12-10T10:42:56.408Z",
      startedBy: "a tool, timer or another agent",
      text: 'The Sonnet and Opus test runs are done. Redesigning one scene (3 clocks scenes, each with the critic) costs:\n\n| model | cost per scene | time | critic score | all 13 scenes |\n|---|---|---|---|---|\n| Haiku 5.5 | $0.11 to $0.24 | 2 to 5 min | 4.5 to 6.2 | ~$2.1 |\n| Sonnet 5.5 | $0.26 to $0.33 | 1.5 to 2.3 min | 5.0 to 6.7 | ~$3.9 |\n| Opus 5.5 | $1.06 to $1.19 | 4 to 4.7 min | 6.5 to 7.2 | ~$15 |\n\nThese scores are the critic\'s ratings during generation; the Opus judge has not scored these runs.\n\n- **Sonnet** is the fastest and barely costs more than Haiku. That makes it the right default for scene redesigns.\n- **Opus** costs about 4 times as much but is clearly better, so it fits the final generation, as you said.\n- **Patches** on Sonnet and Opus are not measured yet; they still show "no estimate yet".\n\nI sent these numbers to the build session as the starting estimates. They sit in one data file, so real runs can replace them later.',
    },
  ],
  blocks: [
    {
      id: "B1",
      text: "Writing the UI spec first, then the build brief.",
      startedBy: "the user",
    },
    {
      id: "B2",
      text: "The build has started, in two parts.",
      startedBy: "the user",
    },
    {
      id: "B3",
      text: "1. **UI spec** written first: [spec/ui.yaml](/home/user/projects/code/powerprompt/spec/ui.yaml) (4420597). It lists every screen of F, its states, and what each input does there, Esc and the mouse wheel included. Tests later check each input against it.\n2. **First part of the app**, being built now by [powerprompt web client: shell and playground](t3-thread://v2/6ce7de3a-4335-40e6-b7df-0d4c4724d1d1/thread:delegated-task:command%3Amcp%3Afa620cbb-68cd-4aa7-8e65-067fa03ea0c8%3Adelegate-task%3A5ea65a34-ce59-4ebd-ad29-7cdb8c10599b) as `packages/web`:\n   - **Stack:** React with React Aria for the controls and CodeMirror as the editor.\n   - **Preview page** first, showing every part of the app in each of its states.\n   - **Screens:** the editor screen, the menu with Ctrl+K, settings, overview, present and first run, all with the real clocks data.\n   - **Live words:** changed words reach the stage in under 100 ms, and the stage follows the cursor.\n   - **Saving:** the talk saves to a folder, or into the browser where folder access isn't available.\n   - **Tests:** inputs checked against the spec, random sequences of edits and cursor moves, and a layout check at three widths. Finally it gets compared with mock frames 1 and 2.",
      startedBy: "the user",
    },
    {
      id: "B4",
      text: "Next, after this part: generation through `/v1` (automatic updates with a daily limit, a model per action, spend tracking), then the web package for dotfiles to deploy. The Sonnet and Opus cost runs are still going.",
      startedBy: "the user",
    },
    {
      id: "B5",
      text: "The Sonnet and Opus test runs are done. Redesigning one scene (3 clocks scenes, each with the critic) costs:",
      startedBy: "a tool, timer or another agent",
    },
    {
      id: "B6",
      text: "| model | cost per scene | time | critic score | all 13 scenes |\n|---|---|---|---|---|\n| Haiku 5.5 | $0.11 to $0.24 | 2 to 5 min | 4.5 to 6.2 | ~$2.1 |\n| Sonnet 5.5 | $0.26 to $0.33 | 1.5 to 2.3 min | 5.0 to 6.7 | ~$3.9 |\n| Opus 5.5 | $1.06 to $1.19 | 4 to 4.7 min | 6.5 to 7.2 | ~$15 |",
      startedBy: "a tool, timer or another agent",
    },
    {
      id: "B7",
      text: "These scores are the critic's ratings during generation; the Opus judge has not scored these runs.",
      startedBy: "a tool, timer or another agent",
    },
    {
      id: "B8",
      text: '- **Sonnet** is the fastest and barely costs more than Haiku. That makes it the right default for scene redesigns.\n- **Opus** costs about 4 times as much but is clearly better, so it fits the final generation, as you said.\n- **Patches** on Sonnet and Opus are not measured yet; they still show "no estimate yet".',
      startedBy: "a tool, timer or another agent",
    },
    {
      id: "B9",
      text: "I sent these numbers to the build session as the starting estimates. They sit in one data file, so real runs can replace them later.",
      startedBy: "a tool, timer or another agent",
    },
  ],
  digest: {
    parts: [
      {
        kind: "answer",
        answers: "U2",
        topic: "Cost per model per scene",
        headline: "Sonnet for scene redesigns, Opus for the final generation",
        blocks: ["B5", "B6", "B7", "B8"],
        focus: "B6",
        facts: [
          {
            label: "Sonnet/scene",
            value: "$0.26 to $0.33",
          },
          {
            label: "Opus/scene",
            value: "$1.06 to $1.19",
          },
          {
            label: "Haiku/scene",
            value: "$0.11 to $0.24",
          },
        ],
        state: "done",
        user_action: null,
      },
      {
        kind: "answer",
        answers: "U1",
        topic: "Where costs are measured",
        headline: "Cost numbers go in one data file; patches are not yet measured",
        blocks: ["B9"],
        focus: null,
        facts: [
          {
            label: "Measured",
            value: "Scene redesigns only",
          },
          {
            label: "Patches",
            value: "No estimate yet",
          },
        ],
        state: "done",
        user_action: null,
      },
      {
        kind: "state",
        answers: null,
        topic: "Web client build in progress",
        headline: "UI spec done; web client shell being built now",
        blocks: ["B2", "B3", "B4"],
        focus: null,
        facts: [
          {
            label: "Package",
            value: "packages/web",
          },
          {
            label: "Stack",
            value: "React, React Aria, CodeMirror",
          },
          {
            label: "Next",
            value: "Generation via /v1",
          },
        ],
        state: "working",
        user_action: null,
      },
    ],
  },
} as const;
