/** Message prefix of every VariableResolutionError raised for unresolved project variables. */
export const VARIABLES_UNRESOLVED_MESSAGE = "Project variables could not be resolved";

/** Thrown when a used project variable cannot be resolved. The message names keys only, never values or decrypt internals, so it is safe to show users. */
export class VariableResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VariableResolutionError";
  }
}
