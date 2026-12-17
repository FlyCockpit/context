-- from 20261213175749_add_mcp_scopes.check.sql
-- Both rows were inserted before the scopes migration.
SELECT 'legacy API token must keep read and propose only' AS failure
WHERE NOT EXISTS (
  SELECT 1 FROM mcp_agent_token
  WHERE id = 'fx_token' AND scopes = ARRAY['mcp:read', 'mcp:propose']::text[]
);
SELECT 'legacy OAuth grant must keep read and propose only' AS failure
WHERE NOT EXISTS (
  SELECT 1 FROM mcp_grant
  WHERE id = 'fx_grant' AND scopes = ARRAY['mcp:read', 'mcp:propose']::text[]
);
