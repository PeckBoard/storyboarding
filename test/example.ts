/// Every finding needs an example picture (history.test.ts); in the tests about
/// other things the pane beside it serves. `example: null` leaves it out.
export function withExample(tool: string, args: any): any {
  if (tool !== "sbr_finding" || !args || typeof args !== "object" || "example" in args) return args;
  return { ...args, example: { kind: "picture", note: "as drawn there", pane: args.pane === 0 ? 1 : 0 } };
}
