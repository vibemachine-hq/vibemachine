// The scenario suite's process runtime (task 218) lives in the node package since VM-1546: the node's test-only
// scripted replay mode runs its sessions the same way.
export { ProcessRuntime, type ProcessRuntimeOptions } from '@vibem/node';
