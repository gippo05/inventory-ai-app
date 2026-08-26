import type { ExecutionContext } from "../../../../shared/primitives/execution-context";

export interface SalesExecutionContextProvider {
  getExecutionContext(): Promise<ExecutionContext | null>;
}
