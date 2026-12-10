import { zenLeftAfterThis, type ZenBoardRow } from "@t3tools/client-runtime/state/zen-board";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useGT } from "gt-react";

import { useProjects } from "~/state/entities";
import { buildThreadRouteParams } from "~/threadRoutes";
import { getMainAppHref } from "../sidebar/mainAppLocation";
import { ZenBoard } from "./ZenBoard";
import { ZenOverviewHostFilter } from "./ZenOverviewHostFilter";
import { useZenBoard } from "./useZenBoard";
import { zenThreadKey } from "./zen.logic";
import { zenOverviewCloseTarget } from "./zenOverview.logic";
import { dispatchZen, setZenAtTarget, useZenStore } from "./zenStore";

/** The board of every project: the page one step away from the Zen card, opened with Esc. */
export function ZenBoardPage() {
  const gt = useGT();
  const navigate = useNavigate();
  const search = useSearch({ from: "/_chat/zen_/overview" });
  const projectList = useProjects();
  const { board, unknown, hosts } = useZenBoard();
  const queueItems = useZenStore((state) => state.machine.view.items);
  const names = new Map(
    projectList.map((project) => [`${project.environmentId}:${project.id}`, project.title]),
  );
  const projectName = (row: ZenBoardRow) =>
    row.projectId === null
      ? gt`No project`
      : (names.get(`${row.environmentId}:${row.projectId}`) ?? gt`Project`);

  const leave = () => {
    const target = zenOverviewCloseTarget(
      search,
      queueItems.map((item) => item.key),
    );
    if (target.to === "app") {
      void navigate({ href: getMainAppHref() });
      return;
    }
    if (target.card !== null) dispatchZen({ type: "go", key: target.card });
    void navigate({ to: "/zen" });
  };
  const openThread = (thread: ScopedThreadRef) =>
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(thread) });
  const openCard = (row: ZenBoardRow) => {
    const card =
      row.card === null ? undefined : queueItems.find((item) => item.key === row.card?.key);
    if (card === undefined) {
      if (row.latest !== null) openThread(row.latest);
      return;
    }
    dispatchZen({ type: "go", key: card.key });
    void navigate({ to: "/zen" });
  };
  // The card he left takes the reply, with the picked session as its @ target.
  const writeTo = (thread: ScopedThreadRef) => {
    const card = queueItems.find((item) => item.key === search.card) ?? queueItems[0];
    if (card === undefined) {
      openThread(thread);
      return;
    }
    dispatchZen({ type: "go", key: card.key });
    setZenAtTarget(thread);
    void navigate({ to: "/zen" });
  };
  const left = queueItems.find((item) => item.key === search.card);
  const initialSelected =
    left === undefined
      ? null
      : (board.sections
          .flatMap((section) => section.rows)
          .find((row) =>
            row.sessions.some(
              (session) => zenThreadKey(session.thread) === zenThreadKey(left.thread),
            ),
          )?.key ?? null);

  return (
    <ZenBoard
      board={board}
      projectName={projectName}
      left={zenLeftAfterThis(queueItems.length)}
      unknown={unknown}
      hostFilter={<ZenOverviewHostFilter hosts={hosts} />}
      initialSelected={initialSelected}
      fromZen={search.from === "zen"}
      onOpenCard={openCard}
      onOpenThread={openThread}
      onWriteTo={writeTo}
      onResume={() => {
        const first = left ?? queueItems[0];
        if (first !== undefined) dispatchZen({ type: "go", key: first.key });
        void navigate({ to: "/zen" });
      }}
      onLeave={leave}
      onOpenUsage={() => void navigate({ to: "/usage" })}
    />
  );
}
