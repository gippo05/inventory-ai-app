import "server-only";

import {
  loadComposedWholesaleWorkspaceViewModel,
  type WholesaleWorkspaceLoadInput,
} from "./composed-workspace-queries";
import type { WholesaleWorkspaceViewModel } from "../presentation/orders/orders-view-model";

export function loadWholesaleWorkspaceViewModel(input: WholesaleWorkspaceLoadInput): Promise<WholesaleWorkspaceViewModel> {
  return loadComposedWholesaleWorkspaceViewModel(input);
}
