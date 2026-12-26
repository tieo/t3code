import { RegistryContext } from "@effect/atom-react";
import {
  candidateSession,
  candidateKey as keyOf,
  candidateList,
  candidateOrigin,
} from "@t3tools/client-runtime/state/agenda";
import {
  useContext,
  useEffect,
  useLayoutEffect,
  useState,
  useRef,
  useSyncExternalStore,
} from "react";
import { useGT, useMessages } from "gt-react";
import { ArrowLeftIcon } from "lucide-react";

import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";

import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { Button } from "../ui/button";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { AgendaCandidatePage, AgendaCandidateRead } from "@t3tools/contracts/infoItems";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

type Item = AgendaCandidatePage["items"][number];
type Host = EnvironmentId;
type Feed = { scope: AgendaCandidateRead["scope"]; title: string };
export function CandidateReview({
  feeds,
  projectTitles,
  available,
  title,
  back,
}: {
  feeds: readonly Feed[];
  projectTitles: ReadonlyMap<string, string>;
  available: ReadonlyMap<Host, string>;
  title: string;
  back: () => void;
}) {
  const gt = useGT();
  const m = useMessages();

  const registry = useContext(RegistryContext);
  const [session] = useState(() => candidateSession(registry, serverEnvironment));
  const state = useSyncExternalStore(session.subscribe, session.snapshot);
  const { busy, detail, pages, target, failed } = state;
  const { connected, loading, rows, selectedFeed, missing } = candidateList(
    feeds,
    available,
    state,
  );
  const selected = selectedFeed ? detail?.items[0] : undefined;
  const writable = useEnvironmentScope(
    selected?.ref.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const trigger = useRef<HTMLButtonElement | null>(null),
    header = useRef<HTMLButtonElement>(null);
  const origin = (feed: Feed, row: Item) => candidateOrigin(feed, row, projectTitles);
  const { apply, choose: setTarget } = session;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep the mounted panel subscribed to authorized hosts
  useLayoutEffect(() => {
    session.sync(feeds, available);
  }, [session, feeds, available]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- release connections and cancel outstanding reads on panel exit
  useLayoutEffect(() => session.dispose, [session]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- move focus only across list and source transitions
  useEffect(() => {
    header.current?.focus();
  }, [!!selected]);
  function leave() {
    if (!detail) {
      back();
      return;
    }
    session.close();
    requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
  }
  function kind(row: Item) {
    return row.kind === "request"
      ? gt`Request`
      : row.kind === "promise"
        ? gt`Promise`
        : gt`Instruction`;
  }
  function status(row: Item) {
    return row.state === "created"
      ? gt`Created`
      : row.state === "attached"
        ? gt`Linked`
        : row.state === "dismissed"
          ? gt`Dismissed`
          : gt`Pending`;
  }

  return (
    <section
      data-agenda-candidates=""
      aria-label={gt`Suggestions`}
      aria-busy={busy || loading}
      className="absolute inset-0 flex min-h-0 flex-col bg-background"
      onKeyDown={(e) => {
        if (e.key === "Escape" && !e.defaultPrevented) {
          e.stopPropagation();
          leave();
        }
      }}
    >
      <header className="flex items-center gap-2 border-b p-2">
        <Button ref={header} variant="ghost" size="icon-sm" aria-label={gt`Back`} onClick={leave}>
          <ArrowLeftIcon />
        </Button>
        <div className="min-w-0">
          <h2 className="font-medium">{gt`Suggestions`}</h2>
          <p className="truncate text-xs text-muted-foreground">
            {selected && selectedFeed ? origin(selectedFeed, selected) : title}
          </p>
        </div>
      </header>
      {(busy || loading) && <progress className="h-1 w-full" />}
      {!feeds.length && <div role="alert">{gt`Review unavailable`}</div>}
      {missing.map(({ scope: { environmentId: id }, title: label }) => (
        <div key={id} role="alert" className="p-2 text-sm">
          {label} · {gt`Unavailable`}{" "}
          {available.has(id) && (
            <Button variant="ghost" onClick={() => session.retry(id)}>{gt`Refresh`}</Button>
          )}
        </div>
      ))}
      {failed && (
        <div role="alert" className="p-2">
          {gt`Review unavailable`}{" "}
          <Button onClick={() => session.retry(failed)}>{gt`Refresh`}</Button>
        </div>
      )}
      <div hidden={!!selected} className="min-h-0 flex-1 overflow-y-auto">
        {rows.map(({ row, feed }) => (
          <button
            type="button"
            key={keyOf(row.ref)}
            disabled={busy}
            className="flex min-h-12 w-full flex-wrap items-center justify-between gap-2 border-b px-3 py-2 text-sm hover:bg-muted"
            onClick={(e) => {
              trigger.current = e.currentTarget;
              void session.open(row.ref);
            }}
          >
            {!feed.scope.threadId && (
              <span className="w-full truncate text-left text-xs text-muted-foreground">
                {origin(feed, row)}
              </span>
            )}
            <span>{kind(row)}</span>
            <time className="text-xs text-muted-foreground" dateTime={row.at}>
              {formatRelativeTimeLabel(row.at, m)}
            </time>
            <span>{status(row)}</span>
          </button>
        ))}
        {feeds.length > 0 &&
          feeds.every(
            (f) => available.has(f.scope.environmentId) && pages.get(f.scope.environmentId),
          ) &&
          !rows.length && <p className="p-3 text-muted-foreground">{gt`No suggestions`}</p>}
        {connected.map(({ scope, title: label }) => {
          const after = pages.get(scope.environmentId)?.next;
          return (
            after && (
              <Button
                key={scope.environmentId}
                disabled={busy}
                variant="ghost"
                onClick={() => void session.more(scope.environmentId)}
              >
                {gt`Show more`}
                {feeds.length > 1 && " · " + label}
              </Button>
            )
          );
        })}
      </div>
      {selected && detail && (
        <div className="min-h-0 flex-1 overflow-y-auto p-3">
          <div className="flex flex-wrap justify-between gap-2">
            <h3 className="font-medium">{kind(selected)}</h3>
            <span role="status">{status(selected)}</span>
          </div>
          <h4 className="mt-4 text-xs text-muted-foreground">{gt`Original message`}</h4>
          <blockquote className="mt-1 mb-4 whitespace-pre-wrap wrap-anywhere">
            {detail.source}
          </blockquote>
          {selected.state === "attached" && (
            <p className="mb-3 wrap-anywhere">{detail.linkedText ?? gt`Request unavailable`}</p>
          )}
          {writable && (
            <fieldset disabled={busy} className="flex min-w-0 flex-wrap gap-2">
              {selected.state === "pending" ? (
                <>
                  <Button onClick={() => void apply("create")}>{gt`Create request`}</Button>
                  <Button
                    variant="ghost"
                    onClick={() => void apply("dismiss")}
                  >{gt`Dismiss`}</Button>
                  {detail.targets.length > 0 && (
                    <div className="flex w-full min-w-0 flex-col items-start gap-2 border-t pt-3">
                      <select
                        aria-label={gt`Existing request`}
                        className="w-full rounded border bg-background p-2 text-sm"
                        value={target ?? ""}
                        onChange={(e) =>
                          setTarget(
                            detail.targets.find((t) => t.itemId === e.target.value)?.itemId ?? null,
                          )
                        }
                      >
                        <option value="">{gt`Existing request`}</option>
                        {detail.targets.map((t) => (
                          <option key={t.itemId} value={t.itemId}>
                            {t.text}
                          </option>
                        ))}
                      </select>
                      {detail.targetNext && (
                        <Button
                          variant="ghost"
                          onClick={() => void session.moreTargets()}
                        >{gt`More requests`}</Button>
                      )}
                      <Button
                        disabled={!target}
                        variant="outline"
                        onClick={() => void apply("attach")}
                      >{gt`Link request`}</Button>
                    </div>
                  )}
                </>
              ) : selected.state === "created" ? (
                <Button
                  variant="outline"
                  onClick={() => void apply("drop-created")}
                >{gt`Undo and drop request`}</Button>
              ) : (
                <Button variant="outline" onClick={() => void apply("undo")}>{gt`Undo`}</Button>
              )}
            </fieldset>
          )}
        </div>
      )}
    </section>
  );
}
