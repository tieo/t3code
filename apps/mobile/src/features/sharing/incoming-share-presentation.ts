export interface IncomingSharePresentationState {
  readonly presentedShareId: string | null;
  readonly dismissedShareIds: ReadonlyArray<string>;
}

export interface IncomingSharePresentationTransition {
  readonly state: IncomingSharePresentationState;
  readonly shareIdToPresent: string | null;
}

export const EMPTY_INCOMING_SHARE_PRESENTATION_STATE: IncomingSharePresentationState = {
  presentedShareId: null,
  dismissedShareIds: [],
};

export function transitionIncomingSharePresentation(
  previous: IncomingSharePresentationState,
  input: {
    readonly isShareSheetPresented: boolean;
    readonly pendingShares: ReadonlyArray<{ readonly id: string }>;
  },
): IncomingSharePresentationTransition {
  const pending = input.pendingShares[0]?.id;
  if (pending === undefined) {
    return { state: EMPTY_INCOMING_SHARE_PRESENTATION_STATE, shareIdToPresent: null };
  }

  // The project picker can hide the share route while its import finishes.
  // Only drafts still in the inbox retain their dismissal.
  const pendingIds = new Set(input.pendingShares.map((share) => share.id));
  const dismissedShareIds = previous.dismissedShareIds.filter((id) => pendingIds.has(id));
  const state =
    dismissedShareIds.length === previous.dismissedShareIds.length
      ? previous
      : { ...previous, dismissedShareIds };

  if (input.isShareSheetPresented) {
    // An import can consume the displayed draft before its route closes.
    return {
      state: state.presentedShareId === pending ? state : { ...state, presentedShareId: null },
      shareIdToPresent: null,
    };
  }

  if (state.presentedShareId === pending) {
    return {
      state: {
        presentedShareId: null,
        dismissedShareIds: [...state.dismissedShareIds, pending],
      },
      shareIdToPresent: null,
    };
  }

  if (state.dismissedShareIds.includes(pending)) {
    return { state: { ...state, presentedShareId: null }, shareIdToPresent: null };
  }

  return {
    state: { ...state, presentedShareId: pending },
    shareIdToPresent: pending,
  };
}
