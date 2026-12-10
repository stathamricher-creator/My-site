CREATE TABLE IF NOT EXISTS api_rate_limits (bucket TEXT PRIMARY KEY, hits INTEGER NOT NULL, expires INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS api_rate_limits_expiry ON api_rate_limits(expires);
