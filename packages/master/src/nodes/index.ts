export { NodeService, type NodeChannelInfo, type NodeServiceOptions, type NodeSocket } from './service.js';
export { localNodeName, loopbackUrl, startLocalNode, type LocalNode, type LocalNodeOptions } from './local.js';
export { ALLOW_UNMANAGED_LABEL, DockerActionService, type DockerActionRequest } from './docker-actions.js';
export { OrphanTracker, ORPHAN_GRACE_MS, type Leftover, type OrphanTrackerOptions } from './orphans.js';
