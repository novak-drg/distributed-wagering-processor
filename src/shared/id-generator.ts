/** Source of new identifiers. The domain receives ids as arguments and never calls this. */
export interface IdGenerator {
  next(): string;
}
