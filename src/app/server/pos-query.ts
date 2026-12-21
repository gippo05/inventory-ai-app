import "server-only";

import {
  loadComposedPosWorkspaceViewModel,
  type PosWorkspaceLoadInput,
} from "./composed-workspace-queries";
import type { PosWorkspaceViewModel } from "../presentation/pos/pos-view-model";

export function loadPosWorkspaceViewModel(input: PosWorkspaceLoadInput): Promise<PosWorkspaceViewModel> {
  return loadComposedPosWorkspaceViewModel(input);
}
