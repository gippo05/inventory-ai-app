import { PosWorkspace } from "../presentation/pos";
import { createPosLoadingViewModel } from "../presentation/pos/pos-view-model-adapter";

export default function Loading() {
  return <PosWorkspace viewModel={createPosLoadingViewModel()} />;
}
