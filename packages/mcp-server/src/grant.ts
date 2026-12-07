/**
 * Proof that Majed approved a draft. `execute` needs one, and only the
 * gateway can make one: `mintGrant` is not exported from the package, and
 * the constructor refuses anyone without the module-private key.
 */
const MINT_KEY = Symbol("approval-grant");
/** Every grant the gateway made. Only the constructor adds to it. */
const minted = new WeakSet<object>();

export interface GrantDetails {
  readonly draftId: string;
  readonly approvedBy: string;
  readonly approvedAt: string;
  readonly payloadHash: string;
}

export class ApprovalGrant implements GrantDetails {
  readonly draftId: string;
  readonly approvedBy: string;
  readonly approvedAt: string;
  readonly payloadHash: string;

  constructor(key: symbol, details: GrantDetails) {
    if (key !== MINT_KEY) {
      throw new Error("ApprovalGrant can only be created by the tool gateway after approval");
    }
    this.draftId = details.draftId;
    this.approvedBy = details.approvedBy;
    this.approvedAt = details.approvedAt;
    this.payloadHash = details.payloadHash;
    Object.freeze(this);
    minted.add(this);
  }
}

/**
 * True only for a grant the gateway minted. A tool whose `execute` acts on the
 * world can check it, so a call that did not come through an approval does nothing.
 */
export function isApprovalGrant(value: unknown): value is ApprovalGrant {
  return typeof value === "object" && value !== null && minted.has(value);
}

/** Internal to this package. Never re-export. */
export function mintGrant(details: GrantDetails): ApprovalGrant {
  return new ApprovalGrant(MINT_KEY, details);
}
