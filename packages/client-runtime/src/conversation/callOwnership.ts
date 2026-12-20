// Keep the microphone reserved between utterances and while permissions are pending.
export class CallOwnership {
  private owner: object | null = null;

  claim(owner: object) {
    if (this.owner !== null && this.owner !== owner) return false;
    this.owner = owner;
    return true;
  }

  release(owner: object) {
    if (this.owner === owner) this.owner = null;
  }
}

export const clientCallOwnership = new CallOwnership();
export const CALL_BUSY = "Another voice conversation is active.";
