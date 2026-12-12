export function requiresMcpWriteRevision() {
  return env.selfhosted && process.env.AFFINE_MCP_WRITE_ENABLED === 'true';
}

export function mcpWritesAvailable() {
  return env.dev || env.namespaces.canary || requiresMcpWriteRevision();
}
