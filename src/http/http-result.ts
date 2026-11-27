/** What a presenter hands to a controller: the status, the JSON body and any extra headers. */
export interface HttpResult {
  status: number;
  body: unknown;
  headers?: Readonly<Record<string, string>>;
}
