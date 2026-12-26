import { agendaActions } from "./agendaActions";
import { agendaServerActions } from "./agendaServerActions";

type Item = { readonly key: string; readonly environmentId: string; readonly id: string };

export const startThreadKey = (item: Item) => `thread:${item.key}`;
export const mockRetryKey = (item: Item, questionId: string, optionId: string) =>
  `mock:${item.key}:${questionId}:${optionId}`;

const startThread = (item: Item) => () =>
  agendaServerActions.startRequestThread({ environmentId: item.environmentId, itemId: item.id });
const retryMock = (item: Item, questionId: string, optionId: string) => () =>
  agendaServerActions
    .retryDecisionMock({ environmentId: item.environmentId, itemId: item.id, questionId, optionId })
    .then(() => "");

export const agendaStartThread = (item: Item) =>
  agendaActions.start(startThreadKey(item), startThread(item));
export const agendaRetryStartThread = (item: Item) =>
  agendaActions.retry(startThreadKey(item), startThread(item));
export const agendaRetryMock = (item: Item, questionId: string, optionId: string) => {
  const key = mockRetryKey(item, questionId, optionId);
  const perform = retryMock(item, questionId, optionId);
  // A failed read can be tried again; a finished one starts afresh.
  if (agendaActions.get(key).phase === "done") agendaActions.clear(key);
  if (agendaActions.get(key).phase === "failed") agendaActions.retry(key, perform);
  else agendaActions.start(key, perform);
};
