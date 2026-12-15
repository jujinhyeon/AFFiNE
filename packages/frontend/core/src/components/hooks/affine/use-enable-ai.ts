import { ServerService } from '@affine/core/modules/cloud';
import { FeatureFlagService } from '@affine/core/modules/feature-flag';
import { WorkspaceShareSettingService } from '@affine/core/modules/share-setting';
import { WorkspaceService } from '@affine/core/modules/workspace';
import {
  useLiveData,
  useService,
  useServiceOptional,
} from '@toeverything/infra';

export const useEnableAI = () => {
  const featureFlagService = useService(FeatureFlagService);
  const aiFeature = useLiveData(featureFlagService.flags.enable_ai.$);

  const serverService = useService(ServerService);
  const serverConfig = useLiveData(serverService.server.features$);
  const workspace = useServiceOptional(WorkspaceService)?.workspace;
  const shareSettings =
    workspace && workspace.flavour !== 'local'
      ? workspace.scope.get(WorkspaceShareSettingService).sharePreview
      : undefined;
  const workspaceAi = useLiveData(shareSettings?.enableAi$);

  if (!aiFeature || !serverConfig.copilot) return false;
  return shareSettings ? (workspaceAi ?? undefined) : true;
};
