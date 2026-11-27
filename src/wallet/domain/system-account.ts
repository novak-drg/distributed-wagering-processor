/** House accounts on the other side of every wallet movement, one per currency. */
export enum SystemAccount {
  /** Money that came in to open wallets: the other side of the OPENING credit. */
  Funding = 'FUNDING',
  /** Stakes the house holds: credited by a BET, debited when it is refunded or rolled back. */
  Stakes = 'STAKES',
  /** Prizes the house paid: debited by a WIN, credited when it is rolled back. */
  Payouts = 'PAYOUTS',
}
