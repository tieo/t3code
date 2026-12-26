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
  state: IncomingSharePresentationState,
  input: {
    readonly isShareSheetPresented: boolean;
    readonly pendingShareId: string | null;
  },
): IncomingSharePresentationTransition {
  const pending = input.pendingShareId;
  if (pending === null) {
    return { state: EMPTY_INCOMING_SHARE_PRESENTATION_STATE, shareIdToPresent: null };
  }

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
