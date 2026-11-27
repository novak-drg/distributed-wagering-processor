/** Who is calling. `providerId` is set when the identity is bound to one provider. */
export interface Principal {
  readonly subject: string;
  readonly providerId?: string;
}
