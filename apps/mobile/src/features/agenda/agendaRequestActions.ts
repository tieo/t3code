import { agendaActions } from "./agendaActions";
import { agendaServerActions } from "./agendaServerActions";

type Item = { readonly key: string; readonly environmentId: string; readonly id: string };

export const startThreadKey = (item: Item) => `thread:${item.key}`;
export const mockRetryKey = (item: Item, optionId: string) => `mock:${item.key}:${optionId}`;

const startThread = (item: Item) => () =>
  agendaServerActions.startRequestThread({ environmentId: item.environmentId, itemId: item.id });
const retryMock = (item: Item, optionId: string) => () =>
  agendaServerActions
    .retryDecisionMock({ environmentId: item.environmentId, itemId: item.id, optionId })
    .then(() => "");

export const agendaStartThread = (item: Item) =>
  agendaActions.start(startThreadKey(item), startThread(item));
export const agendaRetryStartThread = (item: Item) =>
  agendaActions.retry(startThreadKey(item), startThread(item));
export const agendaRetryMock = (item: Item, optionId: string) => {
  const key = mockRetryKey(item, optionId);
  const perform = retryMock(item, optionId);
  // A failed read can be tried again; a finished one starts afresh.
  if (agendaActions.get(key).phase === "done") agendaActions.clear(key);
  if (agendaActions.get(key).phase === "failed") agendaActions.retry(key, perform);
  else agendaActions.start(key, perform);
};
