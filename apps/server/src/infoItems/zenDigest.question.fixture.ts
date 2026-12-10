// The stored real v3 answer for corpus card c08 (the Zen round 12 measurement): two separate
// questions, a dartboard order and an SSD rule, each with its own facts and options.
export const C08_V3_ANSWER = {
  title: "2 decisions: a dartboard order and the SSD rule",
  parts: [
    {
      kind: "question",
      answers: null,
      topic: "Dartboard and dart order",
      headline: "Order the Blade 6 with the 22 g darts, or the 24 g De Decker set.",
      blocks: ["B10", "B12", "B14", "B19", "B22"],
      focus: null,
      facts: [
        {
          label: "Board",
          value: "Winmau Blade 6, 50,95 €",
        },
        {
          label: "Go total",
          value: "about 101 €",
        },
        {
          label: "Other total",
          value: "about 93 €, 24 g darts",
        },
      ],
      state: "waiting_on_user",
      user_action: {
        verb: "Choose",
        what: "go or De Decker, then I place the order",
      },
      ask: "Your 24 g CUESOUL is sold out, so should I order the Blade 6 with the 22 g CUESOUL for about 101 € or with the 24 g De Decker for about 93 €?",
      options: [
        {
          label: "Go: Blade 6 + CUESOUL 22 g",
          detail: "About 101 € total from gokarli and Amazon",
          recommended: true,
        },
        {
          label: "De Decker: Blade 6 + 24 g",
          detail: "About 93 € total; Kleinanzeigen darts need your payment",
          recommended: false,
        },
      ],
    },
    {
      kind: "question",
      answers: null,
      topic: "Used SSD rule",
      headline: "Allow a PCIe 3.0 2 TB SSD for 185 €, or keep the PCIe 4.0 rule?",
      blocks: ["B21"],
      focus: null,
      facts: [
        {
          label: "Offer price",
          value: "185 €, incl. shipping",
        },
        {
          label: "eBay median",
          value: "201 € for used sales",
        },
        {
          label: "Wear used",
          value: "about 40 %, no returns",
        },
      ],
      state: "waiting_on_user",
      user_action: {
        verb: "Decide",
        what: "whether PCIe 3.0 drives with DRAM are fine",
      },
      ask: "Should I allow a PCIe 3.0 Samsung 970 EVO Plus 2 TB for 185 €, which is about 40 % worn and sold without returns?",
      options: [
        {
          label: "Keep PCIe 4.0 rule",
          detail: "Buy nothing; the mandate stays as it is",
          recommended: true,
        },
        {
          label: "Allow PCIe 3.0 with DRAM",
          detail: "Lets cheaper drives like this one through",
          recommended: false,
        },
      ],
    },
    {
      kind: "answer",
      answers: "U2",
      topic: "Dartboard recommendation",
      headline: "Buy the Winmau Blade 6 for 50,95 € instead of the Harrows.",
      blocks: ["B1", "B4", "B5", "B6"],
      focus: "B4",
      facts: [
        {
          label: "Pick",
          value: "Winmau Blade 6, 50,95 €",
        },
        {
          label: "Used boards",
          value: "Not better value",
        },
        {
          label: "Confidence",
          value: "About 70 % sure",
        },
      ],
      state: "done",
      user_action: null,
    },
    {
      kind: "answer",
      answers: "U3",
      topic: "Why not the Harrows",
      headline: "The Harrows has the thickest round wire, which causes most bounce-outs.",
      blocks: ["B2"],
      focus: null,
      facts: [
        {
          label: "Wire",
          value: "Round, the thickest kind",
        },
        {
          label: "Main complaint",
          value: "Bounce-outs",
        },
        {
          label: "Listed because",
          value: "It was the cheapest",
        },
      ],
      state: "done",
      user_action: null,
    },
    {
      kind: "answer",
      answers: "U1",
      topic: "Same darts, 24 g sold out",
      headline: "Your 24 g CUESOUL is sold out everywhere; 22 g is the closest match.",
      blocks: ["B7", "B8", "B9", "B11", "B13"],
      focus: "B8",
      facts: [
        {
          label: "Sold out",
          value: "CUESOUL 24 g, everywhere",
        },
        {
          label: "Closest",
          value: "CUESOUL 22 g, 49,99 €",
        },
        {
          label: "Weight check",
          value: "Buy stops if no weight set",
        },
      ],
      state: "done",
      user_action: null,
    },
    {
      kind: "result",
      answers: null,
      topic: "SSD watch: nothing bought",
      headline: "I bought no SSD: all three 2 TB drives break a buy rule.",
      blocks: ["B15", "B16", "B17"],
      focus: "B16",
      facts: [
        {
          label: "Drives checked",
          value: "3",
        },
        {
          label: "Bought",
          value: "0",
        },
        {
          label: "Micron 3400",
          value: "Good, but no allowed payment",
        },
      ],
      state: "done",
      user_action: null,
    },
    {
      kind: "result",
      answers: null,
      topic: "Sold-price lookup fixed",
      headline: "The price lookup bug is fixed; the 185 € Samsung is 16 € below median.",
      blocks: ["B18", "B20"],
      focus: null,
      facts: [
        {
          label: "Median sale",
          value: "201 €, 43 sales on eBay",
        },
        {
          label: "Offer vs median",
          value: "16 € below",
        },
      ],
      state: "done",
      user_action: null,
    },
  ],
} as const;
